import fs from "node:fs";
import { PublicKey, type Transaction } from "@solana/web3.js";
import {
  DlmmTxBuilder,
  JupiterClient,
  MM_TRIGGER_BINS,
  TxSender,
  WSOL_MINT,
  mmMoveAdds,
  mmBinPrice,
  mmDecide,
  mmIdleExpired,
  mmPlace,
  mmRangeAfter,
  mmWidth,
  type BuiltTxs,
  type Logger,
  type MmRange,
} from "@binflip/core";

/**
 * Live follow mode: when the leader opens a position we open our own (fixed small lot) in
 * the same pool, run the engine's rebalances on OUR position ourselves, and close when the
 * leader closes (or after the idle timeout). Entries/exits come from the leader until our
 * own rules are ready; the mechanics are ours.
 *
 * Safety: started only when the service runs in live mode (DRY_RUN=0 + LIVE_CONFIRMED=1)
 * AND MM_LIVE=1; fixed lot; max open positions; wallet reserve; kill file stops new opens.
 * One action per position at a time; every action is simulated before it is signed, so a
 * move the price has already invalidated costs nothing.
 */
export interface LiveOptions {
  lotLamports: bigint;
  maxPositions: number;
  reserveLamports: bigint;
  slippageBins: number;
  priorityMicroLamports: number;
  stateFile: string;
  killFile: string;
  /** If this file exists, every open position is closed (and its token sold). */
  closeAllFile: string;
  /** At most one of our positions per pool (set when several leader wallets are followed; see poolTaken). */
  onePerPool?: boolean;
  /** Sell requests for tokens sitting in the wallet (see takeSellRequests). */
  sellFile?: string;
  /**
   * Close after this long without a move (seconds). OFF unless set: on the full archive the
   * leader closed at a 55-min idle only 9–19% of the time (holdout.mjs, H3 rule view), so in
   * follow mode it would close positions the leader keeps. Missed leader closes are covered by
   * the on-chain leader position check instead.
   */
  idleSec?: number;
  /** Min spacing of outcome lookups for a rebalance in flight, from ticks (default 2000 ms). */
  settleEveryMs?: number;
  /** How often copied leader positions are checked on chain (missed-close backstop, default 60 s). */
  leaderCheckMs?: number;
  /** Non-null = our data is stale (reason): no NEW opens; recovery and closes go on. */
  stale?: () => string | null;
  /**
   * Close the wallet's empty token accounts (rent back, ~0.002 SOL each) for mints no position,
   * open or sale uses, at most this often (ms). Off when unset.
   */
  closeEmptyAccountsMs?: number;
  /**
   * Loss limit (lamports, 0/unset = off): when the realized net of closed copies (position_result,
   * rent of our own token accounts excluded: it comes back when they are closed) falls this far
   * below its level at the last resume, the kill file is written: no new opens, closes go on.
   * Deleting the kill file resumes with a fresh budget (LP Agent's fund protection works the same way).
   */
  maxLossLamports?: bigint;
  /**
   * Safety net (seconds, 0/unset = off): a copy that needs a move and has not managed one for this
   * long is closed (reason `rebalance_stuck`) and its token sold, instead of sitting out of range,
   * unmanaged, for hours whatever the cause (pilot: ETCHY 16 Dec, ZCAT 18 Dec, a 1 % fee token 20 Dec).
   */
  stuckCloseSec?: number;
  /**
   * Follow the leader's lot scaling (0/unset = off). While we hold a copy of a leader's position in a
   * token, that leader's NEXT opens in the same token (any pool) are copied at the same ratio as the
   * first one (our lot / his first lot), up to this many lots in the token in total, and do not take
   * a new slot (maxPositions counts tokens, not positions). The leader's adds to an existing position
   * are not mirrored (December, first act that raised the lot: extra open 134, add 14, move 8). Research: research/ilginc/topups.py,
   * reports/ibrahim-20261222 (his December profit came from these episodes; a fixed lot ≈ 0).
   */
  scaleMaxMult?: number;
}

interface OurPosition {
  leaderPosition: string;
  pool: string;
  position: string;
  mintX: string;
  binStep: number;
  range: MmRange;
  openedAt: number;
  lastMoveAt: number;
  closing?: boolean;
  /**
   * Persisted close intent (leader closed, idle, CLOSE_ALL). Cleared only by removing the record
   * once the close is verified: our close tx confirmed, or the position account is gone on chain.
   */
  closeRequested?: boolean;
  closeReason?: string;
  closeRequestedAt?: number;
  /** Signatures of our close txs, persisted before each broadcast. */
  closeSigs?: SentSig[];
  /**
   * A rebalance that was signed but whose outcome we did not see (lost reply, crash): its
   * signatures and the range it moves us to. While any signature is pending, no new rebalance
   * and no close is built for this position.
   */
  rebalanceInFlight?: { sigs: SentSig[]; range: MmRange; active: number; t: number };
  /**
   * Signatures of our CONFIRMED moves. A move claims fees (and may put back less than it took out),
   * so tokens land in the wallet; their net amount is sold together with the close.
   */
  moveSigs?: string[];
  /** Signatures of the open that created the position (for its result; older state files: none). */
  openSigs?: string[];
  /** Signatures of our moves that landed with an error: they paid fees (for the result). */
  failedSigs?: string[];
  /** Leader wallet, our SOL in, the leader's SOL in (scaling, LiveOptions.scaleMaxMult; older state files: none). */
  leader?: string;
  lamports?: string;
  leaderLamports?: string;
  /** Set on a scale-up copy: the leader position of the first copy in the token (it holds the slot). */
  scaleOf?: string;
}

/**
 * A token sale owed after a confirmed close. Written in the SAME state save that removes the
 * position, so a crash or an RPC error between close and sale cannot lose it; removed only when
 * the wallet holds none of the token any more (sold, or nothing came out).
 */
interface PendingSale {
  leaderPosition: string;
  position: string;
  pool: string;
  mintX: string;
  since: number;
  tries: number;
  nextAt: number;
  /** Our close tx signatures (persisted before broadcast): the owed amount is read from them. */
  closeSigs: SentSig[];
  /** The position's confirmed move signatures: their net token inflow is owed too (claimed fees). */
  moveSigs?: string[];
  /** A sale requested through the sell file: the owed amount is the wallet balance, read by the sale. */
  manual?: boolean;
  /** Net token outflow of THIS position's close (raw units, decimal string); unset until read. */
  amount?: string;
  /** Raw units already sold (confirmed swaps). */
  sold: string;
  /** Balance reads in a row that left nothing this sale may take (see SALE_SHORT_READS). */
  shortReads?: number;
  /**
   * A swap that was signed (and maybe broadcast) whose outcome has not been read yet. What it
   * sold is read from the confirmed tx itself (token and SOL balance changes), never assumed.
   */
  inFlight?: { sigs: SentSig[]; route: "jupiter" | "pool"; requested: string; sentAt: number };
  /** Route for the next attempt; a route is changed only after the previous swap is known NOT to have landed. */
  route?: "jupiter" | "pool";
  /** For the position's result: open and failed-move signatures, when it was opened, every swap signature. */
  openSigs?: string[];
  failedSigs?: string[];
  openedAt?: number;
  saleSigs?: string[];
  lamports?: string;
  scaleOf?: string;
}

/**
 * A closed copy whose result (SOL in and out over all its transactions) is still to be read.
 * Persisted in the same save that ends its sale, so a restart cannot lose it.
 */
interface PendingResult {
  position: string;
  leaderPosition: string;
  pool: string;
  mintX: string;
  openedAt?: number;
  closedAt: number;
  /** false: some of the position's transactions are unknown to us (closed outside the bot, older state). */
  complete: boolean;
  why?: string;
  sigs: string[];
  /** Raw token units still owed by the sale when it ended (0 when everything was sold). */
  unsold: string;
  moves: number;
  tries: number;
  nextAt: number;
  lamports?: string;
  scaleOf?: string;
}

/** What one copy did to the wallet, read from its confirmed transactions (fee payer = us, index 0). */
export interface PositionResult {
  /** SOL balance change over every transaction of the position (lamports). */
  netLamports: bigint;
  /** Network + priority fees paid by those transactions. */
  feeLamports: bigint;
  /** Rent of our token accounts these transactions created: comes back when the empty account is closed. */
  rentHeldLamports: bigint;
  /** Transactions read / not found (never landed). */
  read: number;
  missing: number;
}

/**
 * A signature persisted before its broadcast, with the last block height at which it can land.
 * Every outcome (open, close, sale) is resolved by the one rule TxSender.resolve():
 * confirmed → counts; failed, or expired (chain past lastValid and still not found) → does not;
 * pending → wait. No time-based guesses.
 */
interface SentSig {
  sig: string;
  lastValid?: number;
}
const asSentSig = (x: string | SentSig): SentSig => (typeof x === "string" ? { sig: x } : x); // older state files

/** Retry spacing for a sale that failed: 30 s doubling to 15 min (LP Agent style: keep trying). */
const saleBackoffSec = (tries: number) => Math.min(900, 30 * 2 ** Math.max(0, tries - 1));
/**
 * A sale that finds nothing it may take this many reads in a row ends as `sell_short`: the rest of
 * what it was owed left the wallet another way (an earlier sale of the same mint sold it: pilot,
 * 16 Dec, ETCHY and Hzwq sales waited for days on a 0 balance and kept the health check red).
 * Several reads, so a lagging node's 0 right after a close is waited out.
 */
const SALE_SHORT_READS = 3;

/** Thrown from onSignature: the open was signed but must not be broadcast (STOP / leader close). */
class AbortBeforeBroadcast extends Error {}

/** Preparation (RPC reads + SDK build) of one action may not hold a position longer than this. */
const PREP_TIMEOUT_MS = 45_000;
/** Sending (sign → broadcast → confirm) of one action; after it the chain decides via the signature rule. */
const SEND_TIMEOUT_MS = 150_000;

class TimeoutError extends Error {}

/**
 * Wait for `p` at most `ms`; it keeps running after that. True if it settled in time. For the
 * leader feed: a copy's close (and its sale) must not hold up the reading of the leader's next
 * transactions, whose opens are only copied while they are fresh.
 */
export async function waitAtMost(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = p.then(() => true, () => true);
  const late = new Promise<boolean>((r) => { timer = setTimeout(() => r(false), ms); });
  return Promise.race([settled, late]).finally(() => clearTimeout(timer));
}
function withTimeout<T>(p: Promise<T>, ms: number, what: string, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, rej) => {
    timer = setTimeout(() => { onTimeout?.(); rej(new TimeoutError(`${what} took longer than ${ms} ms`)); }, ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** Older state files stored bare signature strings; convert every place they can occur. */
function upgradePosition<T extends OurPosition>(p: T): T {
  return {
    ...p,
    closing: false,
    closeSigs: p.closeSigs?.map(asSentSig),
    rebalanceInFlight: p.rebalanceInFlight && { ...p.rebalanceInFlight, sigs: p.rebalanceInFlight.sigs.map(asSentSig) },
  };
}
function upgradeSale(x: PendingSale): PendingSale {
  const f = x.inFlight as (PendingSale["inFlight"] & { sig?: string; lastValid?: number; amount?: string }) | undefined;
  return {
    ...x,
    closeSigs: (x.closeSigs ?? []).map(asSentSig),
    sold: x.sold ?? "0",
    nextAt: 0,
    inFlight: f && (f.sigs ? { ...f, sigs: f.sigs.map(asSentSig) } : { sigs: [{ sig: f.sig!, lastValid: f.lastValid }], route: f.route, requested: f.amount ?? "0", sentAt: f.sentAt }),
  };
}

/**
 * An open that has been (or is about to be) broadcast but whose outcome we have not seen yet.
 * Persisted BEFORE the first broadcast (position address + every signature as it is produced +
 * a pending close intent), so a lost RPC reply or a restart cannot leave a position untracked.
 */
interface OpeningRecord extends OurPosition {
  sigs: SentSig[];
  sentAt: number;
  /** The simulated SOL spend (lot + rent + fees + priority) reserved for it: survives a restart. */
  spend?: string;
}


/** An open being prepared (memory only). leader/mint/lamports are set once the copy's group is decided. */
interface PendingOpen {
  closeRequested: boolean;
  reason?: string;
  sent: boolean;
  pool: string;
  leader?: string;
  mint?: string;
  lamports?: bigint;
  leaderLamports?: bigint;
  scaleOf?: string;
  /** true until the group is decided: counts as a slot meanwhile (conservative). */
  undecided?: boolean;
}

/** A copy that belongs to a token group (scaling): what decides the next scale-up. */
interface GroupMember { key: string; leaderPosition: string; leader?: string; mint?: string; lamports: bigint; leaderLamports?: bigint; scaleOf?: string; openedAt: number }

export class LiveMm {
  private readonly ours = new Map<string, OurPosition>(); // by leader position
  private readonly opening = new Map<string, OpeningRecord>(); // broadcast, outcome unknown (persisted)
  private readonly sales = new Map<string, PendingSale>(); // owed after a confirmed close (persisted), by our position
  private readonly moveDeltas = new Map<string, bigint>(); // `${sig}:${mint}` → our wallet's token change in that move (read once)
  private readonly selling = new Set<string>();
  private readonly results = new Map<string, PendingResult>(); // closed copies whose result is still to be read (persisted)
  /** Realized net of closed copies (complete results only, token-account rent excluded), and its level at the last resume. */
  private realized = { lamports: 0n, positions: 0, base: 0n };
  private resulting = false;
  private readonly settleAt = new Map<string, number>(); // our position → next allowed outcome lookup (ms)
  /** One action at a time per position: rebalance, close and outcome lookups run in this chain. */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** SOL set aside for opens that are being prepared or whose outcome is not known yet, by leader position. */
  private readonly reservations = new Map<string, bigint>();
  /** Positions whose range was read back from chain in this process (restart check). */
  private readonly verified = new Set<string>();
  private readonly jupiter = new JupiterClient();

  constructor(
    private readonly builder: DlmmTxBuilder,
    private readonly sender: TxSender,
    private readonly owner: PublicKey,
    private readonly opts: LiveOptions,
    private readonly log: Logger,
    private readonly record: (kind: string, obj: Record<string, unknown>) => void,
  ) {
    if (fs.existsSync(opts.stateFile)) {
      type Saved = { positions: OurPosition[]; opening: OpeningRecord[]; sales?: PendingSale[]; results?: PendingResult[]; realized?: { lamports: string; positions: number; base: string } };
      const raw = JSON.parse(fs.readFileSync(opts.stateFile, "utf8")) as OurPosition[] | Saved;
      const st: Saved = Array.isArray(raw) ? { positions: raw, opening: [] } : raw;
      for (const p of st.positions) this.ours.set(p.leaderPosition, upgradePosition(p));
      for (const o of st.opening ?? []) this.opening.set(o.leaderPosition, { ...upgradePosition(o), sigs: o.sigs.map(asSentSig) });
      for (const x of st.sales ?? []) this.sales.set(x.position, upgradeSale(x));
      for (const r of st.results ?? []) this.results.set(r.position, { ...r, nextAt: 0 });
      if (st.realized) this.realized = { lamports: BigInt(st.realized.lamports), positions: st.realized.positions, base: BigInt(st.realized.base) };
      log.warn({ positions: this.ours.size, opening: this.opening.size, sales: this.sales.size, results: this.results.size }, "live: restored state (opens with unknown outcome are resolved from chain)");
    }
  }

  /**
   * What is in flight, with ages (seconds): for /health, the stats line and the CLOSE_ALL status.
   * `idle` = nothing open, opening, being prepared, closing or owed: safe to stop the service.
   */
  status(now = Math.floor(Date.now() / 1000)) {
    const ps = [...this.ours.values()];
    const age = (ts: Array<number | undefined>) => { const v = ts.filter((x): x is number => x !== undefined); return v.length ? now - Math.min(...v) : null; };
    const s = {
      open: ps.length,
      opening: this.opening.size,
      preparing: this.pending.size,
      rebalancesInFlight: ps.filter((p) => p.rebalanceInFlight).length,
      oldestRebalanceInFlightSec: age(ps.map((p) => p.rebalanceInFlight?.t)),
      closesRequested: ps.filter((p) => p.closeRequested).length,
      oldestCloseRequestSec: age(ps.filter((p) => p.closeRequested).map((p) => p.closeRequestedAt)),
      salesOwed: this.sales.size,
      oldestSaleSec: age([...this.sales.values()].map((x) => x.since)),
      oldestOpeningSec: age([...this.opening.values()].map((o) => o.sentAt)),
      reservedLamports: this.reservedTotal().toString(),
      resultsPending: this.results.size,
      rebalancesStuck: [...this.stuck.keys()].filter((k) => ps.some((p) => p.position === k)).length,
      oldestRebalanceStuckSec: age([...this.stuck.entries()].filter(([k]) => ps.some((p) => p.position === k)).map(([, s]) => s.since)),
      realizedLamports: this.realized.lamports.toString(),
      realizedPositions: this.realized.positions,
      /** realized net since the last resume (what the loss limit compares) */
      sinceResumeLamports: (this.realized.lamports - this.realized.base).toString(),
    };
    return { ...s, idle: s.open + s.opening + s.preparing + s.salesOwed === 0 };
  }

  pools(): string[] {
    return [...new Set([...this.ours.values()].map((p) => p.pool))];
  }

  get openCount(): number {
    return this.ours.size + this.inFlight();
  }

  /** Leader positions we hold a copy of, are opening or preparing to open (who to keep following). */
  leaderPositions(): string[] {
    return [...new Set([...this.ours.keys(), ...this.opening.keys(), ...this.pending.keys()])];
  }

  private save(): void {
    const st = {
      positions: [...this.ours.values()], opening: [...this.opening.values()], sales: [...this.sales.values()], results: [...this.results.values()],
      realized: { lamports: this.realized.lamports.toString(), positions: this.realized.positions, base: this.realized.base.toString() },
    };
    fs.writeFileSync(this.opts.stateFile + ".tmp", JSON.stringify(st, null, 1));
    fs.renameSync(this.opts.stateFile + ".tmp", this.opts.stateFile);
  }

  /**
   * Run `fn` as the only action on `key`: callers queue behind each other (no timeout fall-through).
   * The lock is taken synchronously, so a caller that checks `locks.has` right after sees it.
   */
  private exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key);
    const run = (async () => {
      if (prev) await prev.catch(() => undefined);
      return fn();
    })();
    const tail = run.catch(() => undefined);
    this.locks.set(key, tail);
    void tail.then(() => { if (this.locks.get(key) === tail) this.locks.delete(key); });
    return run;
  }

  /** Read our position's range back from chain (the truth after an open, a rebalance or a restart). */
  private async chainRange(p: OurPosition): Promise<{ lower: number; upper: number } | undefined> {
    try {
      const b = await this.builder.positionBins(p.pool, p.position);
      return { lower: b.lower, upper: b.upper };
    } catch {
      return undefined;
    }
  }

  private async syncRange(p: OurPosition, why: string): Promise<void> {
    const r = await this.chainRange(p);
    if (!r) return;
    this.verified.add(p.position);
    if (r.lower !== p.range.lower || r.upper !== p.range.upper) {
      this.record("live", { t: Math.floor(Date.now() / 1000), kind: "range_from_chain", why, position: p.position, was: { lower: p.range.lower, upper: p.range.upper }, now: r });
      p.range = { ...p.range, ...r };
      this.save();
    }
  }

  private async sendBuilt(built: BuiltTxs, onSignature?: (sig: string, lastValid: number) => Promise<void>): Promise<string[]> {
    const sigs: string[] = [];
    for (let i = 0; i < built.txs.length; i++) {
      const tx = built.txs[i] as Transaction;
      const r = await this.sender.send(tx, built.extraSigners.get(i) ?? [], { priorityMicroLamports: this.opts.priorityMicroLamports, onSignature });
      sigs.push(r.signature);
    }
    return sigs;
  }

  // ── open ──────────────────────────────────────────────────────────────────────
  /**
   * Opens in flight, keyed by leader position. Reserved SYNCHRONOUSLY (before the first await),
   * so concurrent leader opens cannot exceed maxPositions or the SOL budget, and a duplicate open
   * signal for the same leader position is dropped. `closeRequested` records a leader close that
   * arrives while our open is still in flight: before sending we cancel, after it lands we close.
   */
  private readonly pending = new Map<string, PendingOpen>();

  /**
   * Pools we hold, are opening or are preparing to open. İlginç's operator runs two wallets that
   * open the SAME pool within seconds of each other (8 Dec: 28 of 63 opens); following both must
   * not put two of our positions in one pool (twice the risk in one token, two engines moving
   * liquidity in the same bins).
   */
  private poolTaken(pool: string, except?: string): boolean {
    for (const [k, p] of this.ours) if (k !== except && p.pool === pool) return true;
    for (const [k, o] of this.opening) if (k !== except && o.pool === pool) return true;
    for (const [k, s] of this.pending) if (k !== except && s.pool === pool) return true;
    return false;
  }

  /**
   * Slots in use: copies that are not scale-ups (a token group holds one slot), plus opens whose group
   * is not decided yet. Without scaling every copy counts, as before.
   */
  private slotsUsed(except?: string): number {
    // a scale-up whose first copy is gone holds the group's slot itself (one per group)
    const held = (k: string) => this.ours.has(k) || this.opening.has(k) || this.pending.has(k);
    const keys = new Set<string>();
    const add = (k: string, scaleOf?: string) => { if (k !== except) keys.add(scaleOf && held(scaleOf) ? scaleOf : scaleOf ?? k); };
    for (const [k, p] of this.ours) add(k, p.scaleOf);
    for (const [k, o] of this.opening) add(k, o.scaleOf);
    for (const [k, x] of this.pending) add(k, x.scaleOf);
    keys.delete(except ?? "");
    return keys.size;
  }

  /** Our copies (held, opening, prepared with a decided group) of `leader`'s positions in `mint`. */
  private groupMembers(leader: string, mint: string, except: string): GroupMember[] {
    const out: GroupMember[] = [];
    const lot = this.opts.lotLamports;
    const big = (v: string | undefined) => (v === undefined ? undefined : BigInt(v));
    for (const [k, p] of [...this.ours, ...this.opening]) {
      if (k === except || p.leader !== leader || p.mintX !== mint) continue;
      out.push({ key: k, leaderPosition: p.leaderPosition, leader: p.leader, mint: p.mintX, lamports: big(p.lamports) ?? lot, leaderLamports: big(p.leaderLamports), scaleOf: p.scaleOf, openedAt: p.openedAt });
    }
    for (const [k, s] of this.pending) {
      if (k === except || s.undecided || s.leader !== leader || s.mint !== mint) continue;
      out.push({ key: k, leaderPosition: k, leader, mint, lamports: s.lamports ?? lot, leaderLamports: s.leaderLamports, scaleOf: s.scaleOf, openedAt: Number.MAX_SAFE_INTEGER });
    }
    return out;
  }

  private hasCopyOf(leader: string): boolean {
    for (const p of [...this.ours.values(), ...this.opening.values()]) if (p.leader === leader) return true;
    for (const s of this.pending.values()) if (s.leader === leader) return true;
    return false;
  }

  /**
   * Size of a scale-up: the leader's SOL in × the group's ratio (our SOL / his SOL of the first copy,
   * or of the earliest member if the first one is gone), clipped so the group stays within
   * scaleMaxMult lots. Under a quarter lot it is not worth the fees: skipped.
   */
  static scaleAmount(members: Array<Pick<GroupMember, "lamports" | "leaderLamports" | "scaleOf" | "openedAt">>, leaderLamports: bigint, lot: bigint, maxMult: number): { amount: bigint } | { skip: string; extra: Record<string, unknown> } {
    const ref = members.filter((m) => m.leaderLamports && m.leaderLamports > 0n).sort((a, b) => Number(!!a.scaleOf) - Number(!!b.scaleOf) || a.openedAt - b.openedAt)[0];
    if (!ref) return { skip: "scale_no_ratio", extra: {} };
    const cap = (lot * BigInt(Math.round(maxMult * 1000))) / 1000n;
    const held = members.reduce((a, m) => a + m.lamports, 0n);
    const want = (leaderLamports * ref.lamports) / ref.leaderLamports!;
    const amount = want < cap - held ? want : cap - held;
    if (amount < lot / 4n) return { skip: "scale_cap", extra: { want: want.toString(), held: held.toString(), cap: cap.toString() } };
    return { amount };
  }

  get pendingCount(): number {
    return this.inFlight();
  }

  /** Opens not yet in `ours`: being prepared (memory) or broadcast with unknown outcome (persisted). */
  private inFlight(): number {
    return new Set([...this.pending.keys(), ...this.opening.keys()]).size;
  }

  private stopped(): boolean {
    return fs.existsSync(this.opts.killFile) || fs.existsSync(this.opts.closeAllFile);
  }

  async onLeaderOpen(e: { leaderPosition: string; pool: string; t: number; leader?: string; leaderLamports?: bigint }): Promise<void> {
    if (this.ours.has(e.leaderPosition) || this.pending.has(e.leaderPosition) || this.opening.has(e.leaderPosition)) return; // duplicate
    const { leaderLamports: _ll, ...shown } = e;
    const skip = (reason: string, extra: Record<string, unknown> = {}) => this.record("live", { ...shown, kind: "open_skipped", reason, ...extra });
    if (this.stopped()) return skip("kill_file");
    const stale = this.opts.stale?.();
    if (stale) return skip("stale_data", { why: stale });
    // Scaling: a leader's open may be a scale-up of a token we hold, which needs no slot. That is known
    // only after the pool read, so slots and pools are checked after it; with no copy of this leader at
    // all it cannot be a scale-up and the cheap early checks apply as before.
    const scaling = (this.opts.scaleMaxMult ?? 0) > 1 && !!e.leader && (e.leaderLamports ?? 0n) > 0n;
    const maybeScale = scaling && this.hasCopyOf(e.leader!);
    if (!maybeScale) {
      if (this.slotsUsed() >= this.opts.maxPositions) return skip("max_positions");
      if (this.opts.onePerPool && this.poolTaken(e.pool)) return skip("same_pool");
    }
    const slot: PendingOpen = { closeRequested: false, sent: false, pool: e.pool, leader: e.leader, leaderLamports: e.leaderLamports, undecided: true };
    this.pending.set(e.leaderPosition, slot); // reservation: from here on every exit path must release it
    try {
      const info = await withTimeout(this.builder.poolInfo(e.pool), PREP_TIMEOUT_MS, "pool read");
      if (!info.solIsY) return skip("sol_not_y");
      const w = mmWidth(info.binStep);
      if (w > 70) return skip("too_wide", { width: w });
      if (slot.closeRequested) return skip("leader_closed_before_open");

      // Decide the copy's group in one synchronous step (concurrent opens of one token see each other).
      let amount = this.opts.lotLamports;
      const members = scaling ? this.groupMembers(e.leader!, info.mintX, e.leaderPosition) : [];
      if (members.length) {
        const sz = LiveMm.scaleAmount(members, e.leaderLamports!, this.opts.lotLamports, this.opts.scaleMaxMult!);
        if ("skip" in sz) return skip(sz.skip, { mint: info.mintX, ...sz.extra });
        amount = sz.amount;
        const ref = members.find((m) => !m.scaleOf) ?? members[0]!;
        slot.scaleOf = ref.scaleOf ?? ref.leaderPosition;
      } else if (maybeScale) {
        // not a scale-up after all: the slot and pool checks that were deferred
        if (this.slotsUsed(e.leaderPosition) >= this.opts.maxPositions) return skip("max_positions");
        if (this.opts.onePerPool && this.poolTaken(e.pool, e.leaderPosition)) return skip("same_pool");
      }
      slot.mint = info.mintX;
      slot.lamports = amount;
      slot.undecided = false;
      if (slot.scaleOf) this.record("live", { ...shown, kind: "scale_up", scaleOf: slot.scaleOf, mint: info.mintX, lamports: amount.toString(), leaderLamports: e.leaderLamports!.toString(), groupLamports: members.reduce((a, m) => a + m.lamports, 0n).toString() });

      const planned = mmPlace("sol", info.activeBinId, info.binStep);
      const built = await withTimeout(this.builder.open({ pool: e.pool, lowerBinId: planned.lower, upperBinId: planned.upper, amountSol: amount, strategy: "spot", slippagePct: 1 }), PREP_TIMEOUT_MS, "open build");
      // The range the SDK actually built for (it clips a SOL-only range to the active bin it sees).
      const range: MmRange = { ...planned, ...(built.range ?? {}) };
      if (range.lower > range.upper) return skip("range_clipped_away", { planned, built: built.range });
      // Budget: what THIS tx takes from the wallet (simulated: lot + rent + fees + priority), on top
      // of the reserve and of what other opens in flight have set aside. Checked and reserved in one
      // synchronous step, so concurrent opens queue for the money instead of all failing.
      const spend = await withTimeout(this.sender.estimateSpend(built.txs[0] as Transaction, { priorityMicroLamports: this.opts.priorityMicroLamports }), PREP_TIMEOUT_MS, "open simulation");
      const bal = BigInt(await withTimeout(this.builder.connection.getBalance(this.owner, "confirmed"), PREP_TIMEOUT_MS, "balance read"));
      const held = this.reservedTotal();
      if (bal - held < spend + this.opts.reserveLamports) return skip("low_balance", { balance: bal.toString(), spend: spend.toString(), reservedForOthers: held.toString() });
      this.reservations.set(e.leaderPosition, spend);
      // Last point before anything is signed: the leader may have closed, or STOP / CLOSE_ALL may
      // have appeared while we were waiting on RPC.
      if (slot.closeRequested) return skip("leader_closed_before_open");
      if (this.stopped()) return skip("kill_file_before_send");
      const now = Math.floor(Date.now() / 1000);
      const rec: OpeningRecord = {
        leaderPosition: e.leaderPosition, pool: e.pool, position: built.position!, mintX: info.mintX, binStep: info.binStep, range, openedAt: now, lastMoveAt: now, sigs: [], sentAt: now, spend: spend.toString(),
        leader: e.leader, lamports: amount.toString(), leaderLamports: e.leaderLamports?.toString(), scaleOf: slot.scaleOf,
      };
      this.opening.set(e.leaderPosition, rec);
      this.save(); // position address persisted before the first broadcast
      slot.sent = true;
      let timedOut = false;
      try {
        await withTimeout(this.sendBuilt(built, async (sig, lastValid) => {
          // Runs after the sender's simulation and signing, right before the FIRST broadcast:
          // the last chance to honour STOP / CLOSE_ALL / a leader close that arrived meanwhile.
          if (rec.sigs.length === 0) {
            if (timedOut) throw new AbortBeforeBroadcast("send_timeout_before_broadcast");
            if (slot.closeRequested) throw new AbortBeforeBroadcast("leader_closed_before_broadcast");
            if (this.stopped()) throw new AbortBeforeBroadcast("kill_file_before_broadcast");
          }
          rec.sigs.push({ sig, lastValid });
          this.save();
        }), SEND_TIMEOUT_MS, "open send", () => (timedOut = true));
      } catch (err) {
        if (err instanceof AbortBeforeBroadcast || (err instanceof TimeoutError && rec.sigs.length === 0)) {
          this.opening.delete(e.leaderPosition); // nothing was broadcast: nothing to resolve
          this.save();
          return skip(err instanceof AbortBeforeBroadcast ? err.message : "send_timeout_before_broadcast");
        }
        // Outcome uncertain (lost reply, timeout, failure): the chain decides, not the error.
        this.record("live", { ...e, tFail: Math.floor(Date.now() / 1000), kind: "open_uncertain", position: rec.position, sigs: rec.sigs.map((x) => x.sig), error: String((err as Error).message).slice(0, 300) });
        this.log.warn({ err: (err as Error).message, pool: e.pool, position: rec.position }, "live: open outcome uncertain, resolving from chain");
      }
      if (slot.closeRequested) { rec.closeRequested = true; rec.closeReason = slot.reason; }
      await this.resolveOpening(rec, true);
    } catch (err) {
      this.record("live", { ...e, tFail: Math.floor(Date.now() / 1000), kind: "open_failed", sent: slot.sent, error: String((err as Error).message).slice(0, 300) });
      this.log.warn({ err: (err as Error).message, pool: e.pool, sent: slot.sent }, "live: open failed");
    } finally {
      this.pending.delete(e.leaderPosition);
      // The reservation lives while the open may still spend: until it is adopted or dropped.
      if (!this.opening.has(e.leaderPosition)) this.reservations.delete(e.leaderPosition);
    }
  }

  /** SOL set aside for opens in flight; opens restored from a state file count a lot each. */
  private reservedTotal(): bigint {
    let sum = 0n;
    for (const v of this.reservations.values()) sum += v;
    // opens restored from the state file: their persisted simulated spend (older files: the lot)
    for (const [k, o] of this.opening) if (!this.reservations.has(k)) sum += o.spend !== undefined ? BigInt(o.spend) : o.lamports !== undefined ? BigInt(o.lamports) : this.opts.lotLamports;
    return sum;
  }

  /**
   * Decide a broadcast open from the chain: position account exists → adopt it (and close it if
   * the leader already closed); every signature failed or expired (TxSender.resolve) → drop;
   * → drop; otherwise keep the record and look again on the next tick (and after a restart).
   */
  private async resolveOpening(rec: OpeningRecord, justSent = false): Promise<"adopted" | "dropped" | "unknown"> {
    let exists = false;
    try {
      exists = (await this.builder.connection.getAccountInfo(new PublicKey(rec.position), "confirmed")) !== null;
    } catch {
      return "unknown"; // RPC trouble: try again later
    }
    const now = Math.floor(Date.now() / 1000);
    if (exists) {
      const { sigs, sentAt, spend: _spend, ...rest } = rec; // keeps closeRequested: persisted with the position
      const p: OurPosition = { ...rest, openSigs: sigs.map((x) => x.sig) };
      this.opening.delete(rec.leaderPosition);
      this.reservations.delete(rec.leaderPosition);
      this.ours.set(rec.leaderPosition, p);
      this.save();
      await this.syncRange(p, "open");
      this.record("live", { t: now, kind: justSent ? "open" : "open_recovered", ...p, lamports: p.lamports ?? this.opts.lotLamports.toString(), sigs: sigs.map((x) => x.sig) });
      this.log.info({ pool: p.pool, position: p.position, range: p.range, recovered: !justSent }, "live: opened");
      if (p.closeRequested) await this.close(p, p.closeReason ?? "leader_closed");
      return "adopted";
    }
    if (rec.sigs.length === 0) {
      // the signature is persisted before the first broadcast: none means nothing was ever sent
      this.opening.delete(rec.leaderPosition);
      this.save();
      this.reservations.delete(rec.leaderPosition);
      this.record("live", { t: now, kind: "open_dropped", reason: "never_signed", leaderPosition: rec.leaderPosition, position: rec.position, sigs: [] });
      return "dropped";
    }
    const out = await Promise.all(rec.sigs.map((x) => this.sender.resolve(x.sig, x.lastValid).catch(() => "pending" as const)));
    if (out.every((o) => o === "failed" || o === "expired")) {
      this.opening.delete(rec.leaderPosition);
      this.save();
      this.reservations.delete(rec.leaderPosition);
      this.record("live", { t: now, kind: "open_dropped", reason: out.every((o) => o === "failed") ? "tx_failed" : "not_landed", leaderPosition: rec.leaderPosition, position: rec.position, sigs: rec.sigs.map((x) => x.sig), outcomes: out });
      return "dropped";
    }
    // pending, or confirmed but the account is not visible yet: look again next tick
    return "unknown";
  }

  /** Resolve persisted opens with an unknown outcome (after a lost reply or a restart). */
  async recoverOpening(): Promise<void> {
    for (const rec of [...this.opening.values()]) if (!this.pending.has(rec.leaderPosition)) await this.resolveOpening(rec);
  }

  // ── rebalance ─────────────────────────────────────────────────────────────────
  /** A fresh active bin for a pool: move every one of our positions there that needs it. */
  onTick(pool: string, active: number): void {
    for (const p of this.ours.values()) {
      // A persisted close request (pending or not yet sent) blocks every new rebalance.
      if (p.pool !== pool || p.closeRequested || this.locks.has(p.position)) continue;
      if (p.rebalanceInFlight && Date.now() < (this.settleAt.get(p.position) ?? 0)) continue; // resolving: rate-limited
      const d = mmDecide(p.range, active, p.binStep, MM_TRIGGER_BINS);
      if (d.kind === "rebalance") void this.exclusive(p.position, () => this.rebalance(p, active, d.distance));
    }
  }

  /** Runs inside exclusive(p.position). */
  private async rebalance(p: OurPosition, active: number, distance: number): Promise<void> {
    const t = Math.floor(Date.now() / 1000);
    if (p.closeRequested || !this.ours.has(p.leaderPosition)) return; // a close came first
    try {
      // An earlier rebalance with an unknown outcome decides first: never two on top of each other.
      if ((await this.settleRebalance(p)) !== "none") return;
      const removes = [{ minBinId: p.range.lower, maxBinId: p.range.upper, bps: 10_000 }];
      const prep = async () => {
        // Unclaimed fees: the SDK's simulation (claimFee) counts them in what comes out, but they are not
        // liquidity on the other side. In pools that collect fees in SOL only, a token-side position's SOL
        // fees outgrow 5 % of its value after a dump (pilot, ETCHY 16 Dec: 0.0115 SOL fees = 18 % → held
        // for 5 h as "mixed" while the price ran 25 bins away).
        // (a failed read counts no fees: the check is then as strict as before, nothing worse)
        const fees = await this.builder.positionBins(p.pool, p.position).then((b) => ({ x: b.feeX, y: b.feeY }), () => ({ x: 0n, y: 0n }));
        const net = (a: bigint, f: bigint) => (a > f ? a - f : 0n);
        // Every plan decides afresh at ITS active bin: whether to move at all, and to which side
        // (only that side goes back in: the leader never deposits both sides).
        const build = async (at: number) => {
          const d = mmDecide(p.range, at, p.binStep, MM_TRIGGER_BINS);
          if (d.kind !== "rebalance") return { hold: true as const, reason: "no_move_at_sdk_bin", at, distance: d.distance };
          const side = d.next.side;
          // what the withdrawal yields depends on where the price is: simulate it for every plan
          let held = await this.builder.simulateWithdraw(p.pool, p.position, removes);
          const make = (h: { x: bigint; y: bigint }) => {
            const adds = mmMoveAdds(h.x, h.y, p.binStep, at, side);
            if (!adds.length) throw new Error("empty position");
            return this.builder.rebalanceOne({
              pool: p.pool, position: p.position, removes, adds,
              favorX: false, claimFee: true, maxActiveBinSlippage: this.opts.slippageBins, slippagePct: 1,
            }).then((built) => ({ built, adds }));
          };
          let { built, adds } = await make(held);
          // the SDK built against another active bin: the caller plans again there (checks below are for THIS bin)
          if (built.activeId !== undefined && built.activeId !== at) return { hold: false as const, built, adds, at, held, distance: d.distance };
          // The amounts to put back come from the SDK's simulation of THIS transaction (built.withdrawnGross),
          // not from the earlier read: on a fast move that read can see the bin before the price crossed it
          // (pilot 30 Nov: 10 % of the tokens / 0.3 % of the SOL went back in, the rest to the wallet).
          const one = (h: { x: bigint; y: bigint }) => (side === "sol" ? h.y : h.x);
          const close = (a: bigint, b: bigint) => (a > b ? a - b : b - a) * 1000n <= (a > b ? a : b) * 5n; // within 0.5 %
          for (let i = 0; i < 2 && built.withdrawnGross && !close(one(held), one(built.withdrawnGross)); i++) {
            held = built.withdrawnGross;
            ({ built, adds } = await make(held));
          }
          const g = built.withdrawnGross;
          if (g) {
            if (!close(one(held), one(g))) return { hold: true as const, reason: "held_mismatch", at, distance: d.distance, held, gross: g };
            // the position must really be one-sided at this bin: what is on the other side (claimed fees) stays small
            const px = mmBinPrice(p.binStep, at);
            const other = side === "sol" ? Number(net(g.x, fees.x)) * px : Number(net(g.y, fees.y));
            const mine = side === "sol" ? Number(g.y) : Number(g.x) * px;
            if (other > 0.05 * mine) return { hold: true as const, reason: "mixed_at_sdk_bin", at, distance: d.distance, held, gross: g, fees };
          }
          return { hold: false as const, built, adds, at, held, distance: d.distance };
        };
        let r = await build(active);
        // The SDK refetches the pool and its add deltas are relative to ITS active bin: if that is
        // not the bin we planned with, plan again against it (once); a second move → next tick.
        if (!r.hold && r.built.activeId !== undefined && r.built.activeId !== r.at) {
          // (a hold for held_mismatch / mixed is final for this tick: the next tick reads again)
          r = await build(r.built.activeId);
          if (!r.hold && r.built.activeId !== undefined && r.built.activeId !== r.at) throw new Error(`active bin moved while building (${r.at} → ${r.built.activeId})`);
        }
        return r;
      };
      const plan = await withTimeout(prep(), PREP_TIMEOUT_MS, "rebalance preparation");
      if (plan.hold) {
        // no move at the SDK's bin, or amounts that do not add up: nothing is sent, the next tick reads again
        const amounts = "held" in plan && plan.held ? { held: { x: plan.held.x.toString(), y: plan.held.y.toString() }, gross: { x: plan.gross!.x.toString(), y: plan.gross!.y.toString() } } : {};
        const feeRec = "fees" in plan && plan.fees ? { fees: { x: plan.fees.x.toString(), y: plan.fees.y.toString() } } : {};
        this.record("live", { t, kind: "rebalance_dropped", reason: plan.reason, position: p.position, pool: p.pool, plannedActive: active, active: plan.at, distance: plan.distance, ...amounts, ...feeRec });
        this.noteStuck(p, t, plan.reason);
        return;
      }
      const { built, adds, at, held } = plan;
      distance = plan.distance;
      if (p.closeRequested) {
        this.record("live", { t, kind: "rebalance_dropped", reason: "close_requested", position: p.position, pool: p.pool });
        return;
      }
      const range = mmRangeAfter(adds, at);
      const inFlight = { sigs: [] as SentSig[], range, active: at, t };
      p.rebalanceInFlight = inFlight;
      let timedOut = false;
      let sigs: string[];
      try {
        sigs = await withTimeout(this.sendBuilt(built, async (sig, lastValid) => {
          if (inFlight.sigs.length === 0 && (timedOut || p.closeRequested)) throw new AbortBeforeBroadcast(timedOut ? "send_timeout_before_broadcast" : "close_requested_before_broadcast");
          inFlight.sigs.push({ sig, lastValid });
          this.save();
        }), SEND_TIMEOUT_MS, "rebalance send", () => (timedOut = true));
      } catch (err) {
        if (inFlight.sigs.length) {
          // signed and maybe broadcast: the chain decides on a later tick (settleRebalance)
          this.save();
          this.record("live", { t, kind: "rebalance_uncertain", position: p.position, pool: p.pool, active: at, distance, range, sigs: inFlight.sigs.map((x) => x.sig), error: String((err as Error).message).slice(0, 300) });
          return;
        }
        p.rebalanceInFlight = undefined;
        throw err;
      }
      p.rebalanceInFlight = undefined;
      p.range = range;
      p.lastMoveAt = Math.floor(Date.now() / 1000);
      (p.moveSigs ??= []).push(...sigs);
      this.save();
      this.record("live", { t, kind: "rebalance", position: p.position, pool: p.pool, active: at, plannedActive: active, distance, range: p.range, held: { x: held.x.toString(), y: held.y.toString() }, sigs });
      this.stuck.delete(p.position);
      await this.syncRange(p, "rebalance");
    } catch (err) {
      // Expected when the price moved again before we landed (bin slippage): the next tick retries.
      this.record("live", { t, kind: "rebalance_failed", position: p.position, pool: p.pool, active, distance, error: String((err as Error).message).slice(0, 300) });
      this.noteStuck(p, t, "rebalance_failed");
    }
  }

  /**
   * Positions that need a move and have not managed one: since when, and the last reason. Held or
   * failed moves are normal for a few ticks (the price moved again); for minutes they mean the copy
   * is frozen out of range. Reported once (rebalance_stuck), in status(), and by the health check.
   */
  private readonly stuck = new Map<string, { since: number; reason: string; reported: boolean }>();
  private noteStuck(p: OurPosition, t: number, reason: string): void {
    const s = this.stuck.get(p.position) ?? { since: t, reason, reported: false };
    s.reason = reason;
    this.stuck.set(p.position, s);
    if (!s.reported && t - s.since >= 600) {
      s.reported = true;
      this.record("live", { t, kind: "rebalance_stuck", position: p.position, pool: p.pool, since: s.since, reason });
      this.log.warn({ position: p.position, pool: p.pool, minutes: Math.round((t - s.since) / 60), reason }, "live: position needs a move and has not managed one");
    }
    const limit = this.opts.stuckCloseSec ?? 0;
    if (limit > 0 && t - s.since >= limit && !p.closeRequested) {
      this.record("live", { t, kind: "stuck_close", position: p.position, pool: p.pool, leaderPosition: p.leaderPosition, since: s.since, minutes: Math.round((t - s.since) / 60), reason });
      this.log.warn({ position: p.position, pool: p.pool, reason }, "live: closing a copy that could not be moved");
      // queued behind the action running now (this is called inside exclusive): not awaited
      void this.close(p, "rebalance_stuck").catch((err) => this.log.warn({ position: p.position, err: String(err) }, "live: stuck close failed (retried by the next tick)"));
    }
  }

  /**
   * Resolve a rebalance with an unknown outcome (TxSender.resolve on each signature):
   * "pending" → wait (nothing new may be sent); "settled" → resolved now (confirmed: our range is
   * the planned one; failed/expired: unchanged), the next tick decides afresh; "none" → nothing open.
   */
  private async settleRebalance(p: OurPosition): Promise<"none" | "pending" | "settled"> {
    const f = p.rebalanceInFlight;
    if (!f) return "none";
    this.settleAt.set(p.position, Date.now() + (this.opts.settleEveryMs ?? 2000));
    const out = await Promise.all(f.sigs.map((x) => this.sender.resolve(x.sig, x.lastValid).catch(() => "pending" as const)));
    if (out.some((o) => o === "pending")) return "pending";
    const t = Math.floor(Date.now() / 1000);
    if (out.length && out.every((o) => o === "confirmed")) {
      p.range = f.range;
      p.lastMoveAt = t;
      (p.moveSigs ??= []).push(...f.sigs.map((x) => x.sig));
      this.record("live", { t, kind: "rebalance_confirmed", position: p.position, pool: p.pool, active: f.active, range: f.range, sigs: f.sigs.map((x) => x.sig) });
      this.stuck.delete(p.position);
      p.rebalanceInFlight = undefined;
      this.save();
      await this.syncRange(p, "rebalance_confirmed");
      return "settled";
    } else {
      // rebalanceOne is a single tx, so "some confirmed" does not occur; anything else did not move us.
      // One that landed with an error paid its fee: kept for the position's result.
      const failed = f.sigs.filter((_, i) => out[i] === "failed").map((x) => x.sig);
      if (failed.length) (p.failedSigs ??= []).push(...failed);
      this.record("live", { t, kind: "rebalance_not_landed", position: p.position, pool: p.pool, sigs: f.sigs.map((x) => x.sig), outcomes: out });
    }
    p.rebalanceInFlight = undefined;
    this.save();
    return "settled";
  }

  /** Our close txs: is any still pending (may land)? Then no new close may be built. */
  private async closePending(p: OurPosition): Promise<boolean> {
    for (const x of p.closeSigs ?? []) {
      const o = await this.sender.resolve(x.sig, x.lastValid).catch(() => "pending" as const);
      if (o === "pending") return true;
    }
    return false;
  }

  // ── close ─────────────────────────────────────────────────────────────────────
  async onLeaderClose(leaderPosition: string, reason = "leader_closed"): Promise<void> {
    const p = this.ours.get(leaderPosition);
    if (p) return this.close(p, reason); // close() persists the intent first
    const rec = this.opening.get(leaderPosition);
    if (rec) {
      rec.closeRequested = true; // persisted: survives a restart before the open is resolved
      rec.closeReason = reason;
      this.save();
    }
    const inFlight = this.pending.get(leaderPosition);
    if (rec && !inFlight) this.record("live", { t: Math.floor(Date.now() / 1000), kind: "close_deferred", reason, leaderPosition, sent: true });
    if (inFlight) {
      // Our open has not landed yet: record the intent; onLeaderOpen cancels or closes.
      inFlight.closeRequested = true;
      inFlight.reason = reason;
      this.record("live", { t: Math.floor(Date.now() / 1000), kind: "close_deferred", reason, leaderPosition, sent: inFlight.sent });
    }
  }

  /** Idle exit as a backstop (e.g. if we missed the leader's close). */
  /**
   * Backstop for a missed leader close (unreadable tx, downtime gap): every leader position we
   * copy (open or opening) is checked on chain; gone → treated as the leader's close.
   */
  async reconcileLeaderPositions(why = "periodic"): Promise<void> {
    const leaderPositions = [...new Set([...this.ours.keys(), ...this.opening.keys()])];
    if (!leaderPositions.length) return;
    // our own position accounts in the same read: one closed by hand (wallet app) is noticed too
    const own = [...this.ours.values()].filter((p) => !p.closeRequested && !p.closing && !p.rebalanceInFlight && !this.locks.has(p.position));
    const keys = [...leaderPositions, ...own.map((p) => p.position)];
    const infos = await this.builder.connection.getMultipleAccountsInfo(keys.map((k) => new PublicKey(k)), "confirmed");
    for (const [i, lp] of leaderPositions.entries()) {
      if (infos[i] !== null) continue;
      this.record("live", { t: Math.floor(Date.now() / 1000), kind: "leader_position_gone", why, leaderPosition: lp });
      await this.onLeaderClose(lp, "leader_position_gone");
    }
    for (const [j, p] of own.entries()) {
      if (!this.ours.has(p.leaderPosition) || p.closeRequested) continue; // closed with the leader just above
      if (infos[leaderPositions.length + j] !== null) { this.goneStreak.delete(p.position); continue; }
      // gone in two checks in a row (one empty answer can be a lagging RPC node): closed outside the bot
      const n = (this.goneStreak.get(p.position) ?? 0) + 1;
      this.goneStreak.set(p.position, n);
      if (n < 2) continue;
      this.goneStreak.delete(p.position);
      // Drop the record only on a third, fresh read under the position lock; this path never sends a
      // transaction (a close built here could go out if the account reappeared: lagging node).
      await this.exclusive(p.position, async () => {
        if (!this.ours.has(p.leaderPosition) || p.closeRequested || p.rebalanceInFlight) return;
        const again = await this.builder.connection.getAccountInfo(new PublicKey(p.position), "confirmed");
        if (again !== null) return; // it is there after all: keep managing it
        this.ours.delete(p.leaderPosition);
        this.save();
        this.record("live", { t: Math.floor(Date.now() / 1000), kind: "own_position_gone", why, position: p.position, leaderPosition: p.leaderPosition, pool: p.pool });
      });
    }
  }

  private readonly goneStreak = new Map<string, number>();

  /**
   * Sell tokens that sit in the wallet (left by a hand close, or by a move that put back less than it
   * took out), on request: a JSON file [{ "mint": ..., "pool": ... }] at opts.sellFile. Each becomes
   * a persisted sale of the wallet's balance of that mint at the time of the request, run by the same
   * code as the sale after a close (Jupiter, else the pool; outcomes read from chain). The file is
   * renamed once read. WSOL and mints already owed by another sale are refused.
   */
  private async takeSellRequests(now: number): Promise<void> {
    const f = this.opts.sellFile;
    if (!f || !fs.existsSync(f)) return;
    const t = Math.floor(Date.now() / 1000);
    let reqs: Array<{ mint?: string; pool?: string }> = [];
    try { reqs = JSON.parse(fs.readFileSync(f, "utf8")); } catch (err) { reqs = []; this.record("live", { t, kind: "sell_request_invalid", error: String((err as Error).message).slice(0, 200) }); }
    fs.renameSync(f, `${f}.done-${t}`);
    for (const r of Array.isArray(reqs) ? reqs : []) {
      const mint = String(r.mint ?? ""), pool = String(r.pool ?? "");
      const refuse = (reason: string) => this.record("live", { t, kind: "sell_request_refused", reason, mint, pool });
      if (!mint || !pool) { refuse("mint_and_pool_required"); continue; }
      if (mint === WSOL_MINT) { refuse("wsol"); continue; }
      if ([...this.sales.values()].some((x) => x.mintX === mint)) { refuse("already_owed"); continue; }
      // persisted first; the sale reads the wallet balance itself (retried with backoff on a failed read)
      const key = `manual:${mint}:${t}`;
      this.sales.set(key, { leaderPosition: "manual", position: key, pool, mintX: mint, since: t, tries: 0, nextAt: now, closeSigs: [], sold: "0", manual: true });
      this.save();
      this.record("live", { t, kind: "sell_requested", mint, pool });
    }
  }

  private lastLeaderCheck = Date.now(); // main calls reconcileLeaderPositions("startup") itself

  /** Sales owed after a close; true while any is still pending. */
  get pendingSales(): number {
    return this.sales.size;
  }

  /** Was the kill file there at the last look? Its removal is a resume: the loss budget starts afresh. */
  private killSeen: boolean | undefined;

  async checkIdle(now: number): Promise<void> {
    const killed = fs.existsSync(this.opts.killFile);
    if (this.killSeen === true && !killed && this.realized.base !== this.realized.lamports) {
      this.realized.base = this.realized.lamports;
      this.save();
      this.record("live", { t: now, kind: "loss_budget_reset", why: "kill_file_removed", realizedLamports: this.realized.lamports.toString() });
    }
    this.killSeen = killed;
    // CLOSE_ALL first, before anything that can wait on RPC: every position's close intent is
    // persisted at once (a stuck sale or a slow recovery must not keep it from being recorded).
    const closeAll = fs.existsSync(this.opts.closeAllFile);
    if (closeAll) {
      let changed = false;
      for (const p of this.ours.values()) {
        if (p.closeRequested) continue;
        p.closeRequested = true;
        p.closeReason = "close_all_file";
        p.closeRequestedAt = Math.floor(Date.now() / 1000);
        changed = true;
      }
      for (const o of this.opening.values()) if (!o.closeRequested) { o.closeRequested = true; o.closeReason = "close_all_file"; changed = true; }
      if (changed) this.save();
    }
    await this.recoverOpening();
    await this.takeSellRequests(now).catch((err) => this.log.warn({ err: (err as Error).message }, "live: sell request failed"));
    if (Date.now() - this.lastLeaderCheck >= (this.opts.leaderCheckMs ?? 60_000)) {
      this.lastLeaderCheck = Date.now();
      await this.reconcileLeaderPositions().catch((err) => this.log.warn({ err: (err as Error).message }, "live: leader position check failed"));
    }
    // Sales start now and run alongside the closes below; closes never wait for them. The tick waits
    // for them at the END, bounded (a sale stuck on RPC keeps running, one per position).
    const sales = Promise.allSettled([this.retrySales(now), this.processResults(now).catch((err) => this.log.warn({ err: (err as Error).message }, "live: result pass failed"))]);
    for (const p of [...this.ours.values()]) {
      if (p.closing) continue;
      // A rebalance in flight is resolved here too: the price may have come back, so no tick
      // would ask for a rebalance, and our range must not stay stale. After a restart every
      // position's range is read back from chain once.
      if (!this.locks.has(p.position) && (p.rebalanceInFlight || !this.verified.has(p.position))) {
        await this.exclusive(p.position, async () => {
          if (p.rebalanceInFlight) await this.settleRebalance(p);
          if (!this.verified.has(p.position)) await this.syncRange(p, "restart");
        });
      }
      if (p.closeRequested) await this.close(p, p.closeReason ?? "leader_closed"); // restored intent
      else if (closeAll) await this.close(p, "close_all_file");
      else if (this.opts.idleSec && mmIdleExpired(p.lastMoveAt, now, this.opts.idleSec)) await this.close(p, "idle_timeout");
    }
    await withTimeout(sales, PREP_TIMEOUT_MS, "sales").catch(() => undefined);
    await this.closeEmptyAccounts().catch((err) => this.log.warn({ err: (err as Error).message }, "live: empty account close failed"));
  }

  private lastAccountSweep = 0;
  private readonly unclosable = new Set<string>(); // close tx failed for these: not retried in this process

  /**
   * Close the wallet's empty token accounts whose mint nothing of ours uses (rent back). Only when
   * no open is being prepared or resolved (an open built while the account existed would fail if
   * it disappeared), and never for a mint with an open position, a close in progress or a sale owed.
   */
  private async closeEmptyAccounts(): Promise<void> {
    const every = this.opts.closeEmptyAccountsMs;
    if (!every || Date.now() - this.lastAccountSweep < every) return;
    if (this.pending.size || this.opening.size || this.locks.size || this.selling.size) return; // busy: next tick
    if (fs.existsSync(this.opts.killFile)) return;
    this.lastAccountSweep = Date.now();
    const inUse = new Set<string>([...this.ours.values()].map((p) => p.mintX));
    for (const x of this.sales.values()) inUse.add(x.mintX);
    if (this.ours.size || this.sales.size) inUse.add(WSOL_MINT);
    const all = await withTimeout(this.builder.emptyTokenAccounts(), PREP_TIMEOUT_MS, "empty accounts read");
    const list = all.filter((a) => !inUse.has(a.mint) && !this.unclosable.has(a.address));
    if (!list.length) return;
    const t = Math.floor(Date.now() / 1000);
    const perTx = 10;
    for (let i = 0; i < list.length; i += perTx) {
      const part = list.slice(i, i + perTx);
      // the state may have changed while we read: re-check before each send
      if (this.pending.size || this.opening.size || part.some((a) => [...this.ours.values()].some((p) => p.mintX === a.mint))) return;
      try {
        const sigs = await withTimeout(this.sendBuilt(this.builder.closeTokenAccounts(part, perTx)), SEND_TIMEOUT_MS, "account close send");
        this.record("live", { t, kind: "accounts_closed", count: part.length, rentLamports: part.reduce((s, a) => s + a.lamports, 0), mints: part.map((a) => a.mint), sigs });
      } catch (err) {
        for (const a of part) this.unclosable.add(a.address);
        this.record("live", { t, kind: "accounts_close_failed", count: part.length, mints: part.map((a) => a.mint), error: String((err as Error).message).slice(0, 300) });
      }
    }
  }

  private async close(p: OurPosition, reason: string): Promise<void> {
    if (!p.closeRequested) {
      p.closeRequested = true; // persisted before anything is sent: survives a crash from here on
      p.closeReason = reason;
      p.closeRequestedAt = Math.floor(Date.now() / 1000);
      this.save();
    }
    if (p.closing) return;
    p.closing = true;
    try {
      // Queues behind any action on this position (a rebalance being prepared or sent): no parallel
      // close; a rebalance that has not signed yet sees closeRequested and drops itself.
      await this.exclusive(p.position, () => this.closeNow(p, reason));
    } finally {
      p.closing = false;
    }
  }

  /** Runs inside exclusive(p.position). */
  private async closeNow(p: OurPosition, reason: string): Promise<void> {
    if (!this.ours.has(p.leaderPosition)) return;
    const t = Math.floor(Date.now() / 1000);
    const done = async (kind: string, sigs: string[]) => {
      // One atomic save: the position (with its close intent) goes, the owed sale comes.
      if (p.mintX !== WSOL_MINT) this.sales.set(p.position, { leaderPosition: p.leaderPosition, position: p.position, pool: p.pool, mintX: p.mintX, since: t, tries: 0, nextAt: 0, closeSigs: [...(p.closeSigs ?? [])], moveSigs: [...(p.moveSigs ?? [])], sold: "0", openSigs: p.openSigs, failedSigs: p.failedSigs, openedAt: p.openedAt, saleSigs: [], lamports: p.lamports, scaleOf: p.scaleOf });
      else this.queueResult({ leaderPosition: p.leaderPosition, position: p.position, pool: p.pool, mintX: p.mintX, closeSigs: p.closeSigs ?? [], moveSigs: p.moveSigs, openSigs: p.openSigs, failedSigs: p.failedSigs, openedAt: p.openedAt, lamports: p.lamports, scaleOf: p.scaleOf }, t, 0n, p.closeSigs?.length ? undefined : "closed_outside_bot");
      this.ours.delete(p.leaderPosition); // the only place a close intent is cleared
      this.save();
      this.record("live", { t, kind, reason, position: p.position, pool: p.pool, sigs });
      // bounded: a sale stuck on RPC keeps running in the background (one per position) and the
      // next close is not held up; the owed amount is persisted either way
      await withTimeout(this.runSale(p.position, t), PREP_TIMEOUT_MS, "sale after close").catch(() => undefined);
    };
    try {
      // A previous close may have landed with its reply lost (or before a crash): verify on chain.
      if ((await withTimeout(this.builder.connection.getAccountInfo(new PublicKey(p.position), "confirmed"), PREP_TIMEOUT_MS, "position read")) === null) return await done("close_verified", []);
      // The same signature rule before building anything new: a close or a rebalance of ours that
      // may still land → wait for it (the intent stays persisted; the next tick looks again).
      if ((await this.settleRebalance(p)) === "pending" || (await this.closePending(p))) return;
      const built = await withTimeout(this.builder.remove({ pool: p.pool, position: p.position, bps: 10_000, close: true }), PREP_TIMEOUT_MS, "close build");
      let timedOut = false;
      let signed = 0;
      const sigs = await withTimeout(this.sendBuilt(built, async (sig, lastValid) => {
        if (signed === 0 && timedOut) throw new AbortBeforeBroadcast("send_timeout_before_broadcast");
        signed++;
        (p.closeSigs ??= []).push({ sig, lastValid });
        this.save();
      }), SEND_TIMEOUT_MS, "close send", () => (timedOut = true));
      await done("close", sigs);
    } catch (err) {
      // retried by the next tick (the intent is persisted); a recorded signature is resolved first
      this.record("live", { t, kind: "close_failed", reason, position: p.position, pool: p.pool, error: String((err as Error).message).slice(0, 300) });
    }
  }

  // ── results ───────────────────────────────────────────────────────────────────
  /** Called in the same save that ends a copy's sale (or its close, when there is nothing to sell). */
  private queueResult(
    x: { leaderPosition: string; position: string; pool: string; mintX: string; closeSigs: SentSig[]; moveSigs?: string[]; openSigs?: string[]; failedSigs?: string[]; openedAt?: number; saleSigs?: string[]; lamports?: string; scaleOf?: string },
    closedAt: number,
    unsold: bigint,
    why?: string,
  ): void {
    const reason = why ?? (x.openSigs?.length ? undefined : "open_unknown");
    const sigs = [...new Set([...(x.openSigs ?? []), ...(x.moveSigs ?? []), ...(x.failedSigs ?? []), ...x.closeSigs.map((c) => c.sig), ...(x.saleSigs ?? [])])];
    this.results.set(x.position, {
      position: x.position, leaderPosition: x.leaderPosition, pool: x.pool, mintX: x.mintX, openedAt: x.openedAt, closedAt,
      complete: reason === undefined, why: reason, sigs, unsold: unsold.toString(), moves: x.moveSigs?.length ?? 0, tries: 0, nextAt: 0,
      lamports: x.lamports, scaleOf: x.scaleOf,
    });
  }

  /**
   * Read what one copy's transactions did to the wallet. A signature that is not found did not land
   * (an expired first attempt, say); a confirmed one may not be readable for a moment, so the caller
   * retries a result with missing transactions a few times before taking it as final.
   */
  private async readResult(sigs: string[], mint: string): Promise<PositionResult> {
    const me = this.owner.toBase58();
    let net = 0n, fee = 0n, rent = 0n, read = 0, missing = 0;
    const txs: Array<Awaited<ReturnType<typeof this.builder.connection.getTransaction>>> = [];
    for (let i = 0; i < sigs.length; i += 5) {
      txs.push(...(await Promise.all(sigs.slice(i, i + 5).map((sig) => this.builder.connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })))));
    }
    for (const tx of txs) {
      if (!tx?.meta) { missing++; continue; }
      read++;
      const m = tx.meta;
      net += BigInt(m.postBalances[0] ?? 0) - BigInt(m.preBalances[0] ?? 0); // we pay every fee: index 0
      fee += BigInt(m.fee ?? 0);
      // a token account of ours for this mint created here (it did not exist before): its rent comes back when it is closed
      for (const b of m.postTokenBalances ?? []) {
        const i = (b as { accountIndex?: number }).accountIndex;
        if (b.mint !== mint || b.owner !== me || i === undefined) continue;
        if ((m.preBalances[i] ?? 0) === 0 && (m.postBalances[i] ?? 0) > 0) rent += BigInt(m.postBalances[i]!);
      }
    }
    return { netLamports: net, feeLamports: fee, rentHeldLamports: rent, read, missing };
  }

  /** Read due results (one pass at a time); count complete ones toward the realized net and the loss limit. */
  private async processResults(now: number): Promise<void> {
    if (this.resulting) return;
    this.resulting = true;
    try {
      for (const r of [...this.results.values()]) {
        if (now < r.nextAt || !this.results.has(r.position)) continue;
        let res: PositionResult;
        try {
          res = await withTimeout(this.readResult(r.sigs, r.mintX), PREP_TIMEOUT_MS, "result read");
        } catch (err) {
          r.tries++;
          r.nextAt = now + 30;
          if (r.tries < 10) { this.save(); continue; }
          this.results.delete(r.position);
          this.save();
          this.record("live", { t: now, kind: "position_result_failed", position: r.position, error: String((err as Error).message).slice(0, 300) });
          continue;
        }
        if (res.missing && r.tries < 3) { r.tries++; r.nextAt = now + 30; this.save(); continue; } // maybe not readable yet
        const exRent = res.netLamports + res.rentHeldLamports;
        this.results.delete(r.position);
        if (r.complete) { this.realized.lamports += exRent; this.realized.positions++; }
        this.save();
        this.record("live", {
          t: now, kind: "position_result", complete: r.complete, why: r.why, position: r.position, leaderPosition: r.leaderPosition, pool: r.pool, mint: r.mintX,
          openedAt: r.openedAt ?? null, closedAt: r.closedAt, holdSec: r.openedAt !== undefined ? r.closedAt - r.openedAt : null, moves: r.moves,
          lotLamports: r.lamports ?? this.opts.lotLamports.toString(), scaleOf: r.scaleOf, netLamports: res.netLamports.toString(), netExRentLamports: exRent.toString(),
          rentHeldLamports: res.rentHeldLamports.toString(), feeLamports: res.feeLamports.toString(), txs: r.sigs.length, read: res.read, missing: res.missing, unsold: r.unsold,
          realizedLamports: this.realized.lamports.toString(), sinceResumeLamports: (this.realized.lamports - this.realized.base).toString(),
        });
        this.checkLossLimit(now);
      }
    } finally {
      this.resulting = false;
    }
  }

  /** Loss limit (opts.maxLossLamports): write the kill file once the realized net since the last resume is too low. */
  private checkLossLimit(now: number): void {
    const max = this.opts.maxLossLamports;
    if (!max || max <= 0n) return;
    const since = this.realized.lamports - this.realized.base;
    if (since > -max) return;
    if (fs.existsSync(this.opts.killFile)) return; // already stopped: the budget restarts when it is removed
    this.killSeen = true;
    fs.writeFileSync(this.opts.killFile, JSON.stringify({ reason: "loss_limit", t: now, sinceResumeLamports: since.toString(), maxLossLamports: max.toString() }) + "\n");
    this.save();
    this.record("live", { t: now, kind: "loss_limit_hit", sinceResumeLamports: since.toString(), maxLossLamports: max.toString(), killFile: this.opts.killFile });
    this.log.warn({ sinceResumeSol: Number(since) / 1e9, maxLossSol: Number(max) / 1e9 }, "live: loss limit reached, no new opens until the kill file is removed (closes go on)");
  }

  private retrySales(now: number): Promise<unknown> {
    const due = [...this.sales.values()].filter((x) => now >= x.nextAt);
    return Promise.allSettled(due.map((x) => this.runSale(x.position, now).catch((err) => this.log.warn({ err: (err as Error).message }, "live: sale pass failed"))));
  }

  /**
   * Net change of `mint` in our wallet over our close txs, each resolved by TxSender.resolve():
   * confirmed → counted; failed / expired → left out (e.g. a first close attempt that never
   * landed, followed by a confirmed retry); any still pending → undefined (wait).
   * `confirmed` = how many close txs actually landed.
   */
  private async closeOutflow(sigs: SentSig[], mint: string): Promise<{ amount: bigint; confirmed: number } | undefined> {
    let amount = 0n, confirmed = 0;
    const me = this.owner.toBase58();
    for (const x of sigs) {
      const o = await this.sender.resolve(x.sig, x.lastValid);
      if (o === "failed" || o === "expired") continue;
      if (o === "pending") return undefined;
      const tx = await this.builder.connection.getTransaction(x.sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      if (!tx?.meta) return undefined; // confirmed but not readable yet
      if (tx.meta.err) continue;
      const amt = (list: typeof tx.meta.postTokenBalances) =>
        (list ?? []).filter((b) => b.mint === mint && b.owner === me).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
      amount += amt(tx.meta.postTokenBalances) - amt(tx.meta.preTokenBalances);
      confirmed++;
    }
    return { amount, confirmed };
  }

  /**
   * Net change of `mint` in our wallet over our confirmed moves of a position (claimed fees, and
   * whatever a move did not put back; a later move that took some back in counts negative).
   * A tx that is not readable yet → undefined (wait).
   */
  private async moveInflow(sigs: string[], mint: string): Promise<bigint | undefined> {
    let amount = 0n;
    const me = this.owner.toBase58();
    for (const sig of sigs) {
      const key = `${sig}:${mint}`;
      let d = this.moveDeltas.get(key);
      if (d === undefined) {
        const tx = await this.builder.connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
        if (!tx?.meta) return undefined;
        const amt = (list: typeof tx.meta.postTokenBalances) =>
          (list ?? []).filter((b) => b.mint === mint && b.owner === me).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
        d = tx.meta.err ? 0n : amt(tx.meta.postTokenBalances) - amt(tx.meta.preTokenBalances);
        if (this.moveDeltas.size > 20_000) this.moveDeltas.clear(); // a landed tx never changes: the cache only saves reads
        this.moveDeltas.set(key, d);
      }
      amount += d;
    }
    return amount;
  }

  /**
   * Token of `mint` in our wallet that belongs to positions still open: what their moves left in
   * the wallet so far (sold with their own close). A sale must leave it alone, or the next close of
   * that mint comes up short. Unreadable move tx → undefined (wait).
   */
  private async heldByOpen(mint: string): Promise<bigint | undefined> {
    let held = 0n;
    for (const p of this.ours.values()) {
      if (p.mintX !== mint || !p.moveSigs?.length) continue;
      const m = await this.moveInflow(p.moveSigs, mint);
      if (m === undefined) return undefined;
      if (m > 0n) held += m;
    }
    return held;
  }

  /**
   * What a swap's signatures did, read from chain: pending (any may still land, or a confirmed tx
   * is not readable yet) → undefined; otherwise the token our wallet actually gave up and the SOL
   * it actually received over the confirmed ones (a partial fill counts what it filled), and
   * whether anything landed at all.
   */
  private async swapOutcome(sigs: SentSig[], mint: string): Promise<{ landed: boolean; sold: bigint; solIn: bigint } | undefined> {
    let landed = false, sold = 0n, solIn = 0n;
    const me = this.owner.toBase58();
    for (const x of sigs) {
      const o = await this.sender.resolve(x.sig, x.lastValid);
      if (o === "pending") return undefined;
      if (o !== "confirmed") continue;
      const tx = await this.builder.connection.getTransaction(x.sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      if (!tx?.meta) return undefined;
      if (tx.meta.err) continue;
      const amt = (list: typeof tx.meta.postTokenBalances) =>
        (list ?? []).filter((b) => b.mint === mint && b.owner === me).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
      sold += amt(tx.meta.preTokenBalances) - amt(tx.meta.postTokenBalances);
      solIn += BigInt(tx.meta.postBalances[0] ?? 0) - BigInt(tx.meta.preBalances[0] ?? 0); // we are the fee payer (index 0)
      landed = true;
    }
    return { landed, sold, solIn };
  }

  /**
   * Sell what THIS close released, never more: the owed amount is the close txs' net token
   * outflow for the position (other tokens of the same mint in the wallet are left alone), and
   * each pass sells min(owed − sold, balance).
   *
   * Every swap's signatures are persisted before broadcast, and what a swap sold is READ from the
   * confirmed tx (a pool that fills 400 of 1000 counts 400; the other 600 stay owed). The outcome
   * of each swap is resolved by TxSender.resolve(): pending → wait; failed or expired → not sold,
   * and only then may the other route be used. `sell_done` is written only when nothing is owed;
   * a zero wallet balance while tokens are owed is waited out (it can be a stale RPC answer).
   */
  private async runSale(position: string, now: number): Promise<void> {
    const x = this.sales.get(position);
    if (!x || this.selling.has(position)) return;
    this.selling.add(position);
    const t = Math.floor(Date.now() / 1000);
    const retryLater = (error: string, kind = "sell_failed") => {
      x.tries++;
      x.nextAt = now + saleBackoffSec(x.tries);
      this.save();
      this.record("live", { t, kind, mint: x.mintX, position, owed: x.amount === undefined ? null : (BigInt(x.amount) - BigInt(x.sold)).toString(), tries: x.tries, retryInSec: saleBackoffSec(x.tries), error: error.slice(0, 300) });
    };
    /** Account for the swap in flight; true when it is settled (landed or known not to have). */
    const settleInFlight = async (): Promise<boolean> => {
      const f = x.inFlight;
      if (!f) return true;
      const r = await this.swapOutcome(f.sigs, x.mintX);
      if (!r) return false;
      (x.saleSigs ??= []).push(...f.sigs.map((s) => s.sig)); // landed or not: a failed swap paid its fee
      if (r.landed) {
        x.sold = (BigInt(x.sold) + r.sold).toString();
        this.record("live", { t, kind: "sell", via: f.route, mint: x.mintX, position, requested: f.requested, amount: r.sold.toString(), outLamports: r.solIn.toString(), sigs: f.sigs.map((s) => s.sig), owed: x.amount === undefined ? null : (BigInt(x.amount) - BigInt(x.sold)).toString() });
      } else {
        this.record("live", { t, kind: "sell_not_landed", via: f.route, mint: x.mintX, position, sigs: f.sigs.map((s) => s.sig) });
        x.route = f.route === "jupiter" ? "pool" : "jupiter";
      }
      x.inFlight = undefined;
      x.nextAt = 0;
      this.save();
      return true;
    };
    try {
      // 1) a swap from an earlier pass with an unknown outcome: resolve it first
      if (!(await settleInFlight())) {
        x.nextAt = now + 5; // may still land: no new swap until it is known
        return;
      }
      // 2) a sale on request: the wallet's balance of the mint, read once (a failed read is retried)
      if (x.amount === undefined && x.manual) {
        let bal: bigint;
        try { bal = await withTimeout(this.builder.tokenBalance(x.mintX), PREP_TIMEOUT_MS, "token balance read"); } catch (err) { return retryLater(`balance read: ${(err as Error).message}`, "sell_waiting_balance"); }
        if (bal <= 0n) {
          this.sales.delete(position);
          this.save();
          this.record("live", { t, kind: "sell_skipped", reason: "zero_balance", mint: x.mintX, position });
          return;
        }
        x.amount = bal.toString();
        this.save();
        this.record("live", { t, kind: "sell_amount", mint: x.mintX, position, amount: x.amount });
      }
      // 3) how much this close released
      if (x.amount === undefined) {
        if (!x.closeSigs.length) {
          // closed by someone else / before close signatures were recorded: amount unknown, sell nothing
          this.sales.delete(position);
          this.queueResult(x, t, 0n, "closed_outside_bot");
          this.save();
          this.record("live", { t, kind: "sell_skipped", reason: "unknown_close_amount", mint: x.mintX, position });
          return;
        }
        const d = await this.closeOutflow(x.closeSigs, x.mintX);
        if (d === undefined) return retryLater("close outcome pending / tx not readable yet");
        if (d.confirmed === 0) {
          // none of our close txs landed: the position was closed by something else, amount unknown
          this.sales.delete(position);
          this.queueResult(x, t, 0n, "no_confirmed_close");
          this.save();
          this.record("live", { t, kind: "sell_skipped", reason: "no_confirmed_close", mint: x.mintX, position });
          return;
        }
        const fromClose = d.amount > 0n ? d.amount : 0n;
        let fromMoves = 0n;
        if (x.moveSigs?.length) {
          const m = await this.moveInflow(x.moveSigs, x.mintX);
          if (m === undefined) return retryLater("move txs not readable yet");
          fromMoves = m > 0n ? m : 0n;
        }
        x.amount = (fromClose + fromMoves).toString();
        this.save();
        this.record("live", { t, kind: "sell_amount", mint: x.mintX, position, amount: x.amount, fromClose: fromClose.toString(), fromMoves: fromMoves.toString(), moves: x.moveSigs?.length ?? 0 });
      }
      const owed = BigInt(x.amount) - BigInt(x.sold);
      if (owed <= 0n) {
        this.sales.delete(position);
        if (!x.manual) this.queueResult(x, t, 0n);
        this.save();
        this.record("live", { t, kind: "sell_done", mint: x.mintX, position, amount: x.amount, sold: x.sold, tries: x.tries });
        return;
      }
      const bal = await withTimeout(this.builder.tokenBalance(x.mintX), PREP_TIMEOUT_MS, "token balance read");
      // what open positions of the same mint left in the wallet is theirs (sold at their close)
      const held = x.manual ? 0n : await this.heldByOpen(x.mintX);
      if (held === undefined) return retryLater("open positions' move txs not readable yet", "sell_waiting_balance");
      const free = bal > held ? bal - held : 0n;
      const amount = owed < free ? owed : free;
      if (amount <= 0n) {
        x.shortReads = (x.shortReads ?? 0) + 1;
        if (x.shortReads >= SALE_SHORT_READS) {
          this.sales.delete(position);
          if (!x.manual) this.queueResult(x, t, 0n);
          this.save();
          this.record("live", { t, kind: "sell_short", mint: x.mintX, position, amount: x.amount, sold: x.sold, missing: owed.toString(), balance: bal.toString(), heldByOpen: held.toString(), tries: x.tries });
          this.log.warn({ position, mint: x.mintX, missing: owed.toString() }, "sale ended short: the rest of the owed token is no longer in the wallet");
          return;
        }
        return retryLater(`owed ${owed} but the wallet shows ${bal}${held ? ` (${held} of it held by open positions)` : ""}`, "sell_waiting_balance");
      }
      x.shortReads = 0;
      // 3) one swap; signatures persisted before broadcast; the outcome is read from chain
      const mark = (route: "jupiter" | "pool") => async (sig: string, lastValid: number) => {
        x.inFlight ??= { sigs: [], route, requested: amount.toString(), sentAt: Math.floor(Date.now() / 1000) };
        x.inFlight.sigs.push({ sig, lastValid });
        this.save();
      };
      const afterSend = async (err?: unknown) => {
        if (!x.inFlight) return false; // never signed
        if (!(await settleInFlight())) {
          retryLater(`${x.inFlight?.route} outcome unknown, resolving from chain${err ? `: ${(err as Error).message}` : ""}`);
          return true;
        }
        return true;
      };
      const errors: string[] = [];
      if ((x.route ?? "jupiter") === "jupiter") {
        try {
          const q = await withTimeout(this.jupiter.quoteToSol(x.mintX, amount, 300), PREP_TIMEOUT_MS, "jupiter quote");
          const { tx, lastValidBlockHeight } = await withTimeout(this.jupiter.buildSwap(q, this.owner.toBase58(), 200_000), PREP_TIMEOUT_MS, "jupiter build");
          await this.sender.sendVersioned(tx, lastValidBlockHeight, { onSignature: mark("jupiter") });
          await afterSend();
          return;
        } catch (err) {
          if (await afterSend(err)) return; // signed: NO fallback until it is known not to have landed
          errors.push(`jupiter: ${(err as Error).message}`); // never signed: the pool route is safe
        }
      }
      try {
        const s2 = await withTimeout(this.builder.swapTokenToSol({ pool: x.pool, amount, slippageBps: 300 }), PREP_TIMEOUT_MS, "pool quote");
        if (!s2) throw new Error("no pool route");
        await this.sendBuilt(s2.built, mark("pool"));
        await afterSend();
      } catch (err) {
        if (await afterSend(err)) return;
        errors.push(`pool: ${(err as Error).message}`);
        x.route = "jupiter"; // nothing was signed on either route: start over next time
        return retryLater(errors.join(" / "));
      }
    } catch (err) {
      return retryLater(String((err as Error).message));
    } finally {
      this.selling.delete(position);
    }
  }
}
