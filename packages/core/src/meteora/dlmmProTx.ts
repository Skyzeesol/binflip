import { createRequire } from "node:module";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import BN from "bn.js";
import { WSOL_MINT } from "../constants.js";
import type { BuiltTxs } from "./dlmmTx.js";
import type { ProDetail } from "./actions.js";

// Load the CJS build, like the other Meteora SDKs (consistent module resolution under Node).
const require = createRequire(import.meta.url);
type ProModule = typeof import("@meteora-ag/dlmm-pro-sdk");
const pro = require("@meteora-ag/dlmm-pro-sdk") as ProModule;

const Q64 = 2 ** 64;

export interface ProPoolInfo {
  pool: string;
  mintX: string;
  mintY: string;
  solIsX: boolean;
  solIsY: boolean;
  /** Lamports per raw unit of the non-SOL token. null when the pool has no SOL side. */
  tokenPriceLamports: number | null;
  tickCurrentId: number;
  tickSpacing: number;
}

/** One slot of a DLMM Pro position: a tick range with its own liquidity. */
export interface ProSlot {
  index: number;
  lower: number;
  upper: number;
  liquidity: bigint;
}

/** Liquidity to put into (or take out of) one tick range. */
export interface ProRangeAmount {
  lower: number;
  upper: number;
  liquidity: bigint;
}

/** Share of one tick range to take out, in bps. */
export interface ProRangeShare {
  lower: number;
  upper: number;
  bps: number;
}

export type ProSlotsRead = { status: "ok"; nftMint: string; pool: string; layoutVersion: number; slots: ProSlot[] } | { status: "missing" } | { status: "error"; message: string };

const key = (lower: number, upper: number) => `${lower}:${upper}`;
const big = (b: BN | bigint | number) => BigInt(b.toString());
const bn = (b: bigint) => new BN(b.toString());

/** Leader's removed liquidity per range → share of each range, from what is left now (read after the event). */
export function proRemoveShares(removed: ProRangeAmount[], leftNow: ProSlot[]): ProRangeShare[] {
  const left = new Map(leftNow.map((s) => [key(s.lower, s.upper), s.liquidity]));
  const out: ProRangeShare[] = [];
  for (const r of removed) {
    if (r.liquidity <= 0n) continue;
    const rest = left.get(key(r.lower, r.upper)) ?? 0n;
    const bps = Number((r.liquidity * 10_000n) / (r.liquidity + rest));
    if (bps > 0) out.push({ lower: r.lower, upper: r.upper, bps: Math.min(10_000, bps) });
  }
  return out;
}

/** Leader's DLMM Pro remove (by liquidities or by bps) → share per tick range, using its slots as they are now. */
export function proLeaderShares(pro: ProDetail, slots: ProSlot[]): ProRangeShare[] {
  const at = (i: number) => slots.find((x) => x.index === i);
  const indexes = (bitmap: bigint) => {
    const out: number[] = [];
    for (let i = 0; i < 64; i++) if ((bitmap >> BigInt(i)) & 1n) out.push(i);
    return out;
  };
  if (pro.removeBps) {
    const idx = pro.removeBps.bitmap === null ? slots.map((x) => x.index) : indexes(BigInt(pro.removeBps.bitmap));
    return idx.map(at).filter((x): x is NonNullable<typeof x> => !!x).map((x) => ({ lower: x.lower, upper: x.upper, bps: pro.removeBps!.bps }));
  }
  if (!pro.remove) return [];
  const removed = indexes(BigInt(pro.remove.bitmap))
    .map((i, k) => ({ slot: at(i), liquidity: pro.remove!.liquidities[k] ?? 0n }))
    .filter((x) => x.slot)
    .map((x) => ({ lower: x.slot!.lower, upper: x.slot!.upper, liquidity: x.liquidity }));
  return proRemoveShares(removed, slots);
}

/**
 * Meteora DLMM Pro transactions for our agent wallet, via the official SDK.
 * A position is an NFT whose PositionArray holds slots (tick ranges, each with its own
 * liquidity). Copies are matched to the leader by tick range, never by slot index: a
 * leader's `remove_position` can reorder slots.
 */
export class DlmmProTxBuilder {
  readonly client: InstanceType<ProModule["DlmmProClient"]>;

  constructor(
    readonly connection: Connection,
    readonly owner: PublicKey,
  ) {
    this.client = new pro.DlmmProClient(connection, "confirmed");
  }

  private async poolState(pool: string) {
    return this.client.state.fetchPool(new PublicKey(pool));
  }

  async poolInfo(pool: string): Promise<ProPoolInfo> {
    const s = await this.poolState(pool);
    const mintX = s.tokenXMint.toBase58();
    const mintY = s.tokenYMint.toBase58();
    const pxYperX = (Number(s.sqrtPrice.toString()) / Q64) ** 2; // raw Y per raw X
    const solIsX = mintX === WSOL_MINT;
    const solIsY = mintY === WSOL_MINT;
    return {
      pool,
      mintX,
      mintY,
      solIsX,
      solIsY,
      tokenPriceLamports: solIsY ? pxYperX : solIsX ? (pxYperX > 0 ? 1 / pxYperX : null) : null,
      tickCurrentId: s.tickCurrentId,
      tickSpacing: s.tickSpacing,
    };
  }

  /** The position's slots; "missing" (account gone) is kept apart from a failed read (never guess empty). */
  async slots(position: string): Promise<ProSlotsRead> {
    try {
      const pk = new PublicKey(position);
      const info = await this.connection.getAccountInfo(pk, "confirmed");
      if (!info) return { status: "missing" };
      const pa = await this.client.state.fetchPositionArray(pk);
      const ps = await this.client.state.decodePositions(pk, { withReward: await this.withReward(pa.pool) });
      const slots = ps.map((p, index) => ({ index, lower: p.tickLowerId, upper: p.tickUpperId, liquidity: big(p.unlockedLiquidity) }));
      return { status: "ok", nftMint: pa.nftMint.toBase58(), pool: pa.pool.toBase58(), layoutVersion: pa.layoutVersion, slots };
    } catch (err) {
      return { status: "error", message: (err as Error).message };
    }
  }

  private async withReward(pool: PublicKey | string): Promise<boolean> {
    const s = await this.poolState(pool.toString());
    return (s.extensions & 1) === 1;
  }

  private async mustSlots(position: string) {
    const r = await this.slots(position);
    if (r.status !== "ok") throw new Error(`DLMM Pro position ${position} unreadable: ${r.status === "error" ? r.message : "missing"}`);
    return r;
  }

  private base(s: Awaited<ReturnType<DlmmProTxBuilder["poolState"]>>, pool: string, nftMint: PublicKey) {
    return { pool: new PublicKey(pool), nftMint, owner: this.owner, signer: this.owner, tokenXMint: s.tokenXMint, tokenYMint: s.tokenYMint };
  }

  /** Token amounts the given liquidities need at the current price (rounded up by 0.1% + 1; a side needing nothing stays 0). */
  async amountsFor(pool: string, adds: ProRangeAmount[]): Promise<{ x: bigint; y: bigint }> {
    const s = await this.poolState(pool);
    let x = 0n, y = 0n;
    for (const a of adds) {
      const r = pro.getAmountsFromLiquidity({ tickCurrentId: s.tickCurrentId, tickLowerId: a.lower, tickUpperId: a.upper, currentSqrtPrice: s.sqrtPrice, liquidity: bn(a.liquidity) });
      x += big(r.amountX);
      y += big(r.amountY);
    }
    const up = (v: bigint) => (v > 0n ? v + v / 1000n + 1n : 0n);
    return { x: up(x), y: up(y) };
  }

  /**
   * Open a position with the given ranges and (optionally) fund some of them.
   * tx0: open_position (fresh NFT mint co-signs), tx1: add_liquidity.
   */
  async open(p: { pool: string; ranges: Array<{ lower: number; upper: number }>; adds: ProRangeAmount[]; maxX: bigint; maxY: bigint }): Promise<BuiltTxs> {
    const nft = Keypair.generate();
    const tickRanges = p.ranges.map((r) => ({ tickLowerId: r.lower, tickUpperId: r.upper }));
    const opened = await this.client.position.openPosition({ pool: new PublicKey(p.pool), owner: this.owner, payer: this.owner, nftMint: nft.publicKey, tickRanges });
    const txs: Transaction[] = [opened.tx];
    const slots: ProSlot[] = p.ranges.map((r, index) => ({ index, lower: r.lower, upper: r.upper, liquidity: 0n }));
    const add = await this.addTx(p.pool, nft.publicKey, slots, 0, p.adds, p.maxX, p.maxY);
    if (add) txs.push(add);
    return { txs, extraSigners: new Map([[0, [nft]]]), position: opened.position.toBase58() };
  }

  /** Add liquidity to ranges of our position; ranges we don't have yet are appended first (expand_position). */
  async add(p: { pool: string; position: string; adds: ProRangeAmount[]; maxX: bigint; maxY: bigint }): Promise<BuiltTxs> {
    const cur = await this.mustSlots(p.position);
    const nftMint = new PublicKey(cur.nftMint);
    const have = new Set(cur.slots.map((s) => key(s.lower, s.upper)));
    const missing = p.adds.filter((a) => !have.has(key(a.lower, a.upper)));
    const txs: Transaction[] = [];
    let slots = cur.slots;
    let layout = cur.layoutVersion;
    if (missing.length) {
      const tickRanges = missing.map((r) => ({ tickLowerId: r.lower, tickUpperId: r.upper }));
      const ex = await this.client.position.expandPosition({ pool: new PublicKey(p.pool), signer: this.owner, payer: this.owner, owner: this.owner, nftMint, tickRanges });
      txs.push(ex.tx);
      // Expanding appends slots in order; the layout version is left unchecked after it.
      slots = [...slots, ...missing.map((r, i) => ({ index: cur.slots.length + i, lower: r.lower, upper: r.upper, liquidity: 0n }))];
      layout = -1;
    }
    const add = await this.addTx(p.pool, nftMint, slots, layout, p.adds, p.maxX, p.maxY);
    if (add) txs.push(add);
    return { txs, extraSigners: new Map(), position: p.position };
  }

  private async addTx(pool: string, nftMint: PublicKey, slots: ProSlot[], layout: number, adds: ProRangeAmount[], maxX: bigint, maxY: bigint): Promise<Transaction | null> {
    const byKey = new Map(slots.map((s) => [key(s.lower, s.upper), s]));
    const sel = adds
      .filter((a) => a.liquidity > 0n)
      .map((a) => ({ slot: byKey.get(key(a.lower, a.upper))!, liquidity: a.liquidity }))
      .filter((x) => x.slot)
      .sort((a, b) => a.slot.index - b.slot.index);
    if (!sel.length) return null;
    const s = await this.poolState(pool);
    const { tx } = await this.client.position.addLiquidity({
      ...this.base(s, pool, nftMint),
      tickRanges: sel.map((x) => ({ tickLowerId: x.slot.lower, tickUpperId: x.slot.upper })),
      parameters: {
        maxAmountX: bn(maxX),
        maxAmountY: bn(maxY),
        expectedLayoutVersion: layout >= 0 ? layout : null,
        bitmap: pro.liquidityBitmap(sel.map((x) => x.slot.index)),
        liquidities: sel.map((x) => bn(x.liquidity)),
      } as never,
    });
    return tx;
  }

  /** Our liquidity to take out for the leader's per-range shares (ranges we don't hold are ignored). */
  async removeAmounts(position: string, shares: ProRangeShare[]): Promise<ProRangeAmount[]> {
    const cur = await this.mustSlots(position);
    const byKey = new Map(cur.slots.map((s) => [key(s.lower, s.upper), s]));
    return shares
      .map((sh) => {
        const s = byKey.get(key(sh.lower, sh.upper));
        return s ? { lower: s.lower, upper: s.upper, liquidity: sh.bps >= 10_000 ? s.liquidity : (s.liquidity * BigInt(sh.bps)) / 10_000n } : null;
      })
      .filter((x): x is ProRangeAmount => !!x && x.liquidity > 0n);
  }

  /** Remove per-range shares of our liquidity (the leader's remove, matched by tick range). */
  async remove(p: { pool: string; position: string; shares: ProRangeShare[] }): Promise<BuiltTxs> {
    const cur = await this.mustSlots(p.position);
    const byKey = new Map(cur.slots.map((s) => [key(s.lower, s.upper), s]));
    const sel = (await this.removeAmounts(p.position, p.shares)).map((a) => ({ slot: byKey.get(key(a.lower, a.upper))!, liquidity: a.liquidity })).sort((a, b) => a.slot.index - b.slot.index);
    if (!sel.length) return { txs: [], extraSigners: new Map(), position: p.position };
    const s = await this.poolState(p.pool);
    const { tx } = await this.client.position.removeLiquidity({
      ...this.base(s, p.pool, new PublicKey(cur.nftMint)),
      tickRanges: sel.map((x) => ({ tickLowerId: x.slot.lower, tickUpperId: x.slot.upper })),
      parameters: {
        minAmountX: new BN(0),
        minAmountY: new BN(0),
        expectedLayoutVersion: cur.layoutVersion,
        bitmap: pro.liquidityBitmap(sel.map((x) => x.slot.index)),
        liquidities: sel.map((x) => bn(x.liquidity)),
      } as never,
    });
    return { txs: [tx], extraSigners: new Map(), position: p.position };
  }

  /** Remove `bps` of every slot (the whole position when 10000). */
  async removeAll(p: { pool: string; position: string; bps: number }): Promise<BuiltTxs> {
    const cur = await this.mustSlots(p.position);
    const liquid = cur.slots.filter((x) => x.liquidity > 0n);
    if (!liquid.length) return { txs: [], extraSigners: new Map(), position: p.position };
    const s = await this.poolState(p.pool);
    const { tx } = await this.client.position.removeLiquidityByBps({
      ...this.base(s, p.pool, new PublicKey(cur.nftMint)),
      tickRanges: liquid.map((x) => ({ tickLowerId: x.lower, tickUpperId: x.upper })),
      parameters: {
        minAmountX: new BN(0),
        minAmountY: new BN(0),
        expectedLayoutVersion: cur.layoutVersion,
        bps: Math.min(10_000, Math.max(1, p.bps)),
        bitmap: pro.liquidityBitmap(liquid.map((x) => x.index)),
      } as never,
    });
    return { txs: [tx], extraSigners: new Map(), position: p.position };
  }

  /** Refresh + claim every slot's fees. */
  async claim(p: { pool: string; position: string }): Promise<BuiltTxs> {
    const cur = await this.mustSlots(p.position);
    const tx = await this.claimTx(p.pool, cur);
    return { txs: [tx], extraSigners: new Map(), position: p.position };
  }

  private async claimTx(pool: string, cur: { nftMint: string; slots: ProSlot[] }, afterFullRemove = false): Promise<Transaction> {
    const s = await this.poolState(pool);
    const nftMint = new PublicKey(cur.nftMint);
    const all = cur.slots.map((x) => x.index);
    // The refresh reads the ticks of slots holding liquidity; after a full remove in the same tx none hold any.
    const liquid = afterFullRemove ? [] : cur.slots.filter((x) => x.liquidity > 0n);
    const { tx } = await this.client.position.claimFee({
      ...this.base(s, pool, nftMint),
      tickRanges: liquid.map((x) => ({ tickLowerId: x.lower, tickUpperId: x.upper })),
      bitmap: pro.liquidityBitmap(all),
    });
    return tx;
  }

  /** Everything out, fees claimed, NFT + position closed (rent back), in one transaction when it fits. */
  async close(p: { pool: string; position: string }): Promise<BuiltTxs> {
    const cur = await this.mustSlots(p.position);
    const nftMint = new PublicKey(cur.nftMint);
    const out = new Transaction();
    // Claim first (refresh needs the liquid slots' ticks), then remove everything, then close.
    out.add(...(await this.claimTx(p.pool, cur)).instructions);
    // Meteora docs: close_position fails with PositionIsNotEmpty while any slot holds liquidity, pending
    // fees OR pending rewards, so pools with liquidity mining claim every reward slot too.
    for (const ix of await this.rewardClaimIxs(p.pool, cur)) out.add(ix);
    const rm =await this.removeAll({ pool: p.pool, position: p.position, bps: 10_000 });
    for (const t of rm.txs) out.add(...t.instructions);
    const { tx: close } = await this.client.position.closePosition({
      pool: new PublicKey(p.pool),
      owner: this.owner,
      nftMint,
      rentReceiver: this.owner,
      tickRanges: cur.slots.map((x) => ({ tickLowerId: x.lower, tickUpperId: x.upper })),
    });
    out.add(...close.instructions);
    out.feePayer = this.owner;
    return { txs: [out], extraSigners: new Map(), position: p.position };
  }

  /** Refresh + claim instructions for every active reward slot of the pool (none when the pool has no liquidity mining). */
  private async rewardClaimIxs(pool: string, cur: { nftMint: string; slots: ProSlot[] }) {
    if (!(await this.withReward(pool))) return [];
    const { extensions } = await this.client.state.fetchPoolWithExtensions(new PublicKey(pool));
    const liquid = cur.slots.filter((x) => x.liquidity > 0n);
    const ixs: Transaction["instructions"] = [];
    for (const [rewardIndex, r] of (extensions.rewards ?? []).entries()) {
      if (!r || r.mint.equals(PublicKey.default)) continue;
      const { tx } = await this.client.reward.claimReward({
        pool: new PublicKey(pool),
        nftMint: new PublicKey(cur.nftMint),
        owner: this.owner,
        signer: this.owner,
        rewardMint: r.mint,
        rewardIndex,
        bitmap: pro.liquidityBitmap(cur.slots.map((x) => x.index)),
        tickRanges: liquid.map((x) => ({ tickLowerId: x.lower, tickUpperId: x.upper })),
      });
      ixs.push(...tx.instructions);
    }
    return ixs;
  }

  /** Position value in lamports at the pool price, incl. claimable fees (for TP/SL and PnL). */
  async positionValue(pool: string, position: string): Promise<number> {
    const s = await this.poolState(pool);
    const cur = await this.mustSlots(position);
    let x = 0, y = 0;
    for (const sl of cur.slots) {
      if (sl.liquidity === 0n) continue;
      const r = pro.getAmountsFromLiquidity({ tickCurrentId: s.tickCurrentId, tickLowerId: sl.lower, tickUpperId: sl.upper, currentSqrtPrice: s.sqrtPrice, liquidity: bn(sl.liquidity) });
      x += Number(r.amountX.toString());
      y += Number(r.amountY.toString());
    }
    const f = await this.client.position.getClaimableFees({ pool: new PublicKey(pool), nftMint: new PublicKey(cur.nftMint) });
    x += Number(f.feeX.toString());
    y += Number(f.feeY.toString());
    const px = (Number(s.sqrtPrice.toString()) / Q64) ** 2;
    const solIsY = s.tokenYMint.toBase58() === WSOL_MINT;
    return solIsY ? y + x * px : x + (px > 0 ? y / px : 0);
  }
}
