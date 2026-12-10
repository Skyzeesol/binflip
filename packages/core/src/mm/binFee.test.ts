import { createRequire } from "node:module";
import { BorshCoder, BN, type Idl } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import {
  binArrayIndex, binArraysFor, decodeBinArray, decodePosition, newVirtualLp, realUnclaimedFees, vDeposit, vFees, vPlace, vUpdate, vValue,
  type BinState, type Bins,
} from "./binFee.js";

const require = createRequire(import.meta.url);
const coder = new BorshCoder((require("@meteora-ag/dlmm") as typeof import("@meteora-ag/dlmm")).IDL as unknown as Idl);
const Q64 = 1n << 64n;
/** Anchor's accounts.encode writes into a fixed 1000-byte buffer; these accounts are larger. */
function encode(name: string, obj: unknown): Buffer {
  const { layout } = (coder.accounts as unknown as { accountLayouts: Map<string, { layout: { encode(o: unknown, b: Buffer, at: number): number } }> }).accountLayouts.get(name)!;
  const disc = coder.accounts.accountDiscriminator(name);
  const buf = Buffer.alloc(coder.accounts.size(name));
  Buffer.from(disc).copy(buf);
  layout.encode(obj, buf, disc.length);
  return buf;
}
const bin = (o: Partial<BinState>): BinState => ({ x: 0n, y: 0n, price: Q64, supply: 0n, fx: 0n, fy: 0n, ...o });

describe("bin arrays", () => {
  it("indexes with floor, also below zero", () => {
    expect(binArrayIndex(0)).toBe(0);
    expect(binArrayIndex(69)).toBe(0);
    expect(binArrayIndex(70)).toBe(1);
    expect(binArrayIndex(-1)).toBe(-1);
    expect(binArrayIndex(-70)).toBe(-1);
    expect(binArrayIndex(-71)).toBe(-2);
    expect(binArraysFor(-72, 1)).toEqual([-2, -1, 0]);
  });

  it("decodes a BinArray account (amounts, price, supply, fee counters)", async () => {
    const zeroBin = { amount_x: new BN(0), amount_y: new BN(0), price: new BN(0), liquidity_supply: new BN(0), fulfilled_order_amount_x: new BN(0), fulfilled_order_amount_y: new BN(0), limit_order_fee_ask_side: new BN(0), limit_order_fee_bid_side: new BN(0), fee_amount_x_per_token_stored: new BN(0), fee_amount_y_per_token_stored: new BN(0), open_order_amount: new BN(0), total_processing_order_amount: new BN(0), processed_order_remaining_amount: new BN(0), order_age: 0, limit_order_ask_side: 0, _padding_1: [0, 0, 0] };
    const bins = Array.from({ length: 70 }, () => ({ ...zeroBin }));
    bins[5] = { ...zeroBin, amount_x: new BN(123), amount_y: new BN(456), price: new BN((Q64 * 3n).toString()), liquidity_supply: new BN("1000000000000000000000"), fee_amount_x_per_token_stored: new BN((7n << 64n).toString()), fee_amount_y_per_token_stored: new BN((9n << 64n).toString()) };
    const data = encode("BinArray", { index: new BN(-2), version: 1, _padding_1: [0, 0, 0, 0, 0, 0, 0], lb_pair: PublicKey.default, bins });
    const out: Bins = new Map();
    expect(decodeBinArray(data, out)).toBe(-2);
    expect(out.size).toBe(70);
    expect(out.get(-140 + 5)).toEqual({ x: 123n, y: 456n, price: Q64 * 3n, supply: 1000000000000000000000n, fx: 7n << 64n, fy: 9n << 64n });
  });
});

describe("real positions", () => {
  it("decodes PositionV2 incl. extended bins and computes what claim_fee would pay", async () => {
    const zeroFee = { fee_x_per_token_complete: new BN(0), fee_y_per_token_complete: new BN(0), fee_x_pending: new BN(0), fee_y_pending: new BN(0) };
    const zeroRew = { reward_per_token_completes: [new BN(0), new BN(0)], reward_pendings: [new BN(0), new BN(0)] };
    const shares = Array.from({ length: 70 }, () => new BN(0));
    const fees = Array.from({ length: 70 }, () => ({ ...zeroFee }));
    shares[0] = new BN((5n << 64n).toString());
    fees[0] = { ...zeroFee, fee_y_per_token_complete: new BN((2n << 64n).toString()), fee_y_pending: new BN(10) };
    const base = encode("PositionV2", {
      lb_pair: PublicKey.default, owner: PublicKey.default, liquidity_shares: shares, reward_infos: Array.from({ length: 70 }, () => zeroRew), fee_infos: fees,
      lower_bin_id: 100, upper_bin_id: 171, last_updated_at: new BN(0), total_claimed_fee_x_amount: new BN(0), total_claimed_fee_y_amount: new BN(0),
      total_claimed_rewards: [new BN(0), new BN(0)], operator: PublicKey.default, lock_release_point: new BN(0), _padding_0: 0, fee_owner: PublicKey.default,
      version: 0, permissionless_operation_bits: 0, _reserved: Array(85).fill(0),
    });
    // two extended bins (171 − 100 + 1 = 72): shares u128, UserRewardInfo (48), FeeInfo (48)
    const ext = Buffer.alloc(2 * 112);
    const u128 = (b: Buffer, at: number, v: bigint) => { b.writeBigUInt64LE(v & ((1n << 64n) - 1n), at); b.writeBigUInt64LE(v >> 64n, at + 8); };
    u128(ext, 112, 3n << 64n); // bin 171: 3 shares (Q64)
    u128(ext, 112 + 16 + 48, 1n << 64n); // its fee_x checkpoint
    ext.writeBigUInt64LE(4n, 112 + 16 + 48 + 32); // fee_x_pending
    const p = decodePosition(Buffer.concat([base, ext]));
    expect(p.lower).toBe(100);
    expect(p.bins).toHaveLength(72);
    expect(p.bins[71]).toEqual({ bin: 171, shares: 3n << 64n, fxComplete: 1n << 64n, fyComplete: 0n, fxPending: 4n, fyPending: 0n });
    const bins: Bins = new Map([[100, bin({ fy: 6n << 64n })], [171, bin({ fx: 3n << 64n })]]);
    // bin 100: 10 pending + 5 × (6 − 2) = 30 lamports; bin 171: 4 pending + 3 × (3 − 1) = 10 token
    expect(realUnclaimedFees(p, bins)).toEqual({ x: 10n, y: 30n });
  });
});

describe("virtual positions", () => {
  it("gets shares by value and earns the bin's fee counter, diluted by its own share", () => {
    const bins: Bins = new Map([[10, bin({ x: 0n, y: 900n, supply: 900n << 64n })]]);
    const v = newVirtualLp(100);
    vDeposit(v, bins, 10, 0n, 100n);
    expect(v.bins.get(10)!.u).toBe(100n << 64n);
    // a swap adds 0.5 lamport per share unit (Q64.64) to the counter: the bin's 900 + our 100 shares
    bins.get(10)!.fy = 1n << 63n;
    vUpdate(v, bins, 10);
    // undiluted 100 × 0.5 = 50; our shares are not in the supply: × 900 / (900 + 100) = 45
    expect(vFees(v).y).toBe(45n);
  });

  it("keeps sub-unit fees across many small reads (no rounding loss)", () => {
    const mk = () => new Map([[0, bin({ x: 1000n, supply: 1000n << 64n })]]) as Bins;
    const a = newVirtualLp(1), b = newVirtualLp(1);
    const binsA = mk(), binsB = mk();
    vDeposit(a, binsA, 0, 1n, 0n); // 1 share unit next to 1000
    vDeposit(b, binsB, 0, 1n, 0n);
    // 1000 reads each adding 0.3 token per share: the many-reads twin must equal the one-read twin
    for (let i = 1; i <= 1000; i++) { binsA.get(0)!.fx = (3n << 64n) * BigInt(i) / 10n; vUpdate(a, binsA, 5); }
    binsB.get(0)!.fx = (3n << 64n) * 1000n / 10n;
    vUpdate(b, binsB, 5);
    expect(vFees(a).x).toBe(vFees(b).x);
    expect(vFees(a).x).toBe(299n); // 300 × 1000 / 1001
  });

  it("holds amounts in empty bins and converts them at the bin price when the price crosses", () => {
    const bins: Bins = new Map([[-1, bin({ price: 2n * Q64 })]]); // empty bin, 2 lamports per token
    const v = newVirtualLp(100);
    vDeposit(v, bins, -1, 0n, 100n); // SOL below the price
    expect(vUpdate(v, bins, 0)).toEqual({ x: 0n, y: 100n });
    expect(vUpdate(v, bins, -2)).toEqual({ x: 50n, y: 0n }); // the price fell through: bought 50 token
    expect(vUpdate(v, bins, 0)).toEqual({ x: 0n, y: 100n }); // and rose back: sold them
  });

  it("re-places amounts plus fees (compounding) as bid below / ask above the active bin", () => {
    const bins: Bins = new Map();
    for (let i = -3; i <= 3; i++) bins.set(i, bin({ y: 1000n, supply: 1000n << 64n }));
    const v = newVirtualLp(100);
    v.feeYq = (20n << 128n) + 7n; // 20 lamports + a sub-unit remainder
    const compounded = vPlace(v, bins, 0, 2, 0n, 100n);
    expect(compounded).toBe(20n);
    expect([...v.bins.keys()].sort((a, b) => a - b)).toEqual([-2, -1]);
    expect(v.bins.get(-1)!.u).toBe(60n << 64n); // (100 + 20) / 2 per bin
    expect(v.feeYq).toBe(7n);
    expect(vValue(v, 0n, 120n, Q64)).toBe(120n);
  });
});
