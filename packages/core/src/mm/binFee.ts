import { createRequire } from "node:module";
import { BorshCoder, type Idl } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { PROGRAM_IDS } from "../constants.js";

/**
 * Bin-level fee accounting for DLMM, for virtual (paper) positions and for checking real ones.
 *
 * Why: a pool-level estimate (pool fees × our SOL / TVL) spreads the fees over the whole pool,
 * but a 1–2 bin position next to the price only shares the fees of the bins it sits in. Each bin
 * keeps cumulative fee counters per liquidity share (`fee_amount_{x,y}_per_token_stored`, Q64.64),
 * so the fee a share earned between two reads is `share × (counter_now − counter_then) >> 128`.
 * Method from Ibrahim's side (FEE_ENGINE.md, 7 Dec), checked here against the program's own
 * position accounting (see binFee.test.ts and research/ilginc/fee_engine_check.mjs).
 *
 * A virtual position's shares are not in the bin's real supply, so its fee share is diluted by
 * supply / (supply + ours). Our liquidity does not move the price. Bins whose BinArray does not
 * exist (or that are empty) hold our amounts as-is and convert at the bin price when the active
 * bin crosses them; they earn nothing.
 */
const require = createRequire(import.meta.url);
const DLMM_IDL = (require("@meteora-ag/dlmm") as typeof import("@meteora-ag/dlmm")).IDL;
const coder = new BorshCoder(DLMM_IDL as unknown as Idl);

export const BINS_PER_ARRAY = 70;
const Q64 = 1n << 64n;

export interface BinState {
  x: bigint; // raw token
  y: bigint; // lamports
  price: bigint; // Q64.64, raw Y per raw X
  supply: bigint; // liquidity shares
  fx: bigint; // fee_amount_x_per_token_stored (Q64.64)
  fy: bigint;
}
export type Bins = Map<number, BinState>;

export const binArrayIndex = (bin: number): number => Math.floor(bin / BINS_PER_ARRAY);

export function binArrayAddress(pool: string, index: number): string {
  const idx = Buffer.alloc(8);
  idx.writeBigInt64LE(BigInt(index));
  return PublicKey.findProgramAddressSync([Buffer.from("bin_array"), new PublicKey(pool).toBuffer(), idx], new PublicKey(PROGRAM_IDS.DLMM))[0].toBase58();
}

/** The BinArray indices a range [lo, hi] (plus a margin) needs. */
export function binArraysFor(lo: number, hi: number): number[] {
  const out: number[] = [];
  for (let i = binArrayIndex(lo); i <= binArrayIndex(hi); i++) out.push(i);
  return out;
}

const big = (v: unknown): bigint => BigInt(String(v ?? 0));

/** Decode a raw BinArray account into `into` (bin id → state). Returns the array index. */
export function decodeBinArray(data: Buffer, into: Bins = new Map()): number {
  const d = coder.accounts.decode("BinArray", data) as {
    index: unknown;
    bins: Array<{ amount_x: unknown; amount_y: unknown; price: unknown; liquidity_supply: unknown; fee_amount_x_per_token_stored: unknown; fee_amount_y_per_token_stored: unknown }>;
  };
  const index = Number(big(d.index));
  d.bins.forEach((b, i) => {
    into.set(index * BINS_PER_ARRAY + i, { x: big(b.amount_x), y: big(b.amount_y), price: big(b.price), supply: big(b.liquidity_supply), fx: big(b.fee_amount_x_per_token_stored), fy: big(b.fee_amount_y_per_token_stored) });
  });
  return index;
}

/** The DLMM price of a bin as Q64.64 (used for bins whose array is not initialized). */
export function binPriceQ64(binStep: number, bin: number): bigint {
  // float is enough here: only used to value / convert amounts in bins nobody else is in
  return BigInt(Math.round(Math.pow(1 + binStep / 1e4, bin) * 2 ** 32)) << 32n;
}

function getBin(bins: Bins, bin: number, binStep: number): BinState {
  let b = bins.get(bin);
  if (!b) {
    b = { x: 0n, y: 0n, price: binPriceQ64(binStep, bin), supply: 0n, fx: 0n, fy: 0n };
    bins.set(bin, b);
  }
  return b;
}
const binLiquidity = (b: BinState): bigint => b.x * b.price + (b.y << 64n);

// ---------------------------------------------------------------- real positions

export interface RealPositionBin {
  bin: number;
  shares: bigint;
  fxComplete: bigint;
  fyComplete: bigint;
  fxPending: bigint;
  fyPending: bigint;
}
export interface RealPosition {
  pool: string;
  owner: string;
  lower: number;
  upper: number;
  bins: RealPositionBin[];
}

const POSITION_BIN_BYTES = 16 + 48 + 48; // shares u128 + UserRewardInfo + FeeInfo, per extended bin

/** Decode a PositionV2 account, including the extended bins past the first 70. */
export function decodePosition(data: Buffer): RealPosition {
  const d = coder.accounts.decode("PositionV2", data) as {
    lb_pair: PublicKey;
    owner: PublicKey;
    liquidity_shares: unknown[];
    fee_infos: Array<{ fee_x_per_token_complete: unknown; fee_y_per_token_complete: unknown; fee_x_pending: unknown; fee_y_pending: unknown }>;
    lower_bin_id: number;
    upper_bin_id: number;
  };
  const width = d.upper_bin_id - d.lower_bin_id + 1;
  const bins: RealPositionBin[] = [];
  for (let i = 0; i < Math.min(width, 70); i++) {
    const f = d.fee_infos[i]!;
    bins.push({ bin: d.lower_bin_id + i, shares: big(d.liquidity_shares[i]), fxComplete: big(f.fee_x_per_token_complete), fyComplete: big(f.fee_y_per_token_complete), fxPending: big(f.fee_x_pending), fyPending: big(f.fee_y_pending) });
  }
  if (width > 70) {
    const base = coder.accounts.size("PositionV2");
    for (let i = 70; i < width; i++) {
      const o = base + (i - 70) * POSITION_BIN_BYTES;
      if (o + POSITION_BIN_BYTES > data.length) break;
      const u128 = (at: number) => data.readBigUInt64LE(at) + (data.readBigUInt64LE(at + 8) << 64n);
      const fo = o + 16 + 48;
      bins.push({ bin: d.lower_bin_id + i, shares: u128(o), fxComplete: u128(fo), fyComplete: u128(fo + 16), fxPending: data.readBigUInt64LE(fo + 32), fyPending: data.readBigUInt64LE(fo + 40) });
    }
  }
  return { pool: d.lb_pair.toBase58(), owner: d.owner.toBase58(), lower: d.lower_bin_id, upper: d.upper_bin_id, bins };
}

/** What the program would pay on claim_fee now: pending + shares × (counter − checkpoint) >> 128. */
export function realUnclaimedFees(p: RealPosition, bins: Bins): { x: bigint; y: bigint } {
  let x = 0n, y = 0n;
  for (const e of p.bins) {
    x += e.fxPending;
    y += e.fyPending;
    const b = bins.get(e.bin);
    if (!b || e.shares === 0n) continue;
    x += (e.shares * (b.fx - e.fxComplete)) >> 128n;
    y += (e.shares * (b.fy - e.fyComplete)) >> 128n;
  }
  return { x, y };
}

/** The token amounts a real position holds now (shares × bin amount / supply). */
export function realAmounts(p: RealPosition, bins: Bins): { x: bigint; y: bigint } {
  let x = 0n, y = 0n;
  for (const e of p.bins) {
    const b = bins.get(e.bin);
    if (!b || b.supply === 0n || e.shares === 0n) continue;
    x += (e.shares * b.x) / b.supply;
    y += (e.shares * b.y) / b.supply;
  }
  return { x, y };
}

// ---------------------------------------------------------------- virtual positions

export interface VirtualBin {
  u: bigint; // our liquidity shares (not in the bin's supply)
  ownX: bigint; // amounts held outside the bin's books (empty / uninitialized bin)
  ownY: bigint;
  fx: bigint; // fee checkpoints
  fy: bigint;
}
export interface VirtualLp {
  binStep: number;
  bins: Map<number, VirtualBin>;
  /**
   * Fees earned and not yet compounded, kept in Q128 (raw token / lamports × 2^128). Rounding to
   * whole units at every read loses most of a small position's fee in pools whose fee token has
   * few raw units per SOL (WBTC: measured 0.33 of the real fee at 5 s reads); see vFees.
   */
  feeXq: bigint;
  feeYq: bigint;
}

export const newVirtualLp = (binStep: number): VirtualLp => ({ binStep, bins: new Map(), feeXq: 0n, feeYq: 0n });

/** Uncompounded fees in whole raw units. */
export const vFees = (p: VirtualLp): { x: bigint; y: bigint } => ({ x: p.feeXq >> 128n, y: p.feeYq >> 128n });

/** Add x raw token / y lamports to one bin. */
export function vDeposit(p: VirtualLp, bins: Bins, bin: number, x: bigint, y: bigint): void {
  if (x === 0n && y === 0n) return;
  const b = getBin(bins, bin, p.binStep);
  let e = p.bins.get(bin);
  if (!e) {
    e = { u: 0n, ownX: 0n, ownY: 0n, fx: b.fx, fy: b.fy };
    p.bins.set(bin, e);
  }
  const liq = binLiquidity(b);
  if (b.supply > 0n && liq > 0n) e.u += ((x * b.price + (y << 64n)) * b.supply) / liq;
  else {
    e.ownX += x;
    e.ownY += y;
  }
}

/**
 * Bring the position to the current bin states: accrue fees since the last call (moving the
 * checkpoints) and convert lone amounts the price crossed. Returns what it holds now.
 */
export function vUpdate(p: VirtualLp, bins: Bins, active: number): { x: bigint; y: bigint } {
  let X = 0n, Y = 0n;
  for (const [bin, e] of p.bins) {
    const b = getBin(bins, bin, p.binStep);
    if (e.u > 0n && b.supply > 0n) {
      X += (e.u * b.x) / b.supply;
      Y += (e.u * b.y) / b.supply;
      const den = b.supply + e.u;
      if (b.fx > e.fx) p.feeXq += (e.u * (b.fx - e.fx) * b.supply) / den;
      if (b.fy > e.fy) p.feeYq += (e.u * (b.fy - e.fy) * b.supply) / den;
    }
    e.fx = b.fx;
    e.fy = b.fy;
    if (e.ownY > 0n && bin > active) {
      // the price fell through our lone SOL bin: it bought token at that bin's price
      e.ownX += (e.ownY << 64n) / (b.price > 0n ? b.price : 1n);
      e.ownY = 0n;
    } else if (e.ownX > 0n && bin < active) {
      e.ownY += (e.ownX * b.price) >> 64n;
      e.ownX = 0n;
    }
    X += e.ownX;
    Y += e.ownY;
  }
  return { x: X, y: Y };
}

/** Lamports value of amounts + uncompounded fees at a Q64.64 price. */
export function vValue(p: VirtualLp, x: bigint, y: bigint, priceQ64: bigint): bigint {
  const f = vFees(p);
  return y + f.y + (((x + f.x) * priceQ64) >> 64n);
}

/**
 * Withdraw everything (amounts + fees, i.e. compounding) and re-place it the way the engine does:
 * SOL as a bid spread over [active − w, active − 1], token as an ask over [active + 1, active + w].
 * Returns the fees that were compounded (lamports value at the active price) for the books.
 */
export function vPlace(p: VirtualLp, bins: Bins, active: number, w: number, x: bigint, y: bigint): bigint {
  const priceA = getBin(bins, active, p.binStep).price;
  const f = vFees(p);
  const compounded = f.y + ((f.x * priceA) >> 64n);
  const X = x + f.x, Y = y + f.y;
  p.bins = new Map();
  p.feeXq -= f.x << 128n; // keep the sub-unit remainder
  p.feeYq -= f.y << 128n;
  const W = BigInt(w);
  if (Y > 0n) for (let i = 1; i <= w; i++) vDeposit(p, bins, active - i, 0n, Y / W);
  if (X > 0n) for (let i = 1; i <= w; i++) vDeposit(p, bins, active + i, X / W, 0n);
  return compounded;
}

export { Q64 };
