import type { Decoded } from "./decode.js";
import { binPrice } from "../strategy/bins.js";

/**
 * A DLMM position's money flows, read from the program's own events in its transactions
 * (the same source LP Agent / Meteora use): what went in, what came out, and fees claimed.
 * Each amount is valued in SOL at the active bin of that transaction.
 *
 *   invested = Σ added      withdrawn = Σ removed      fees = Σ claimed
 *   PnL      = current value (0 once closed) + withdrawn + fees − invested
 *
 * Compound = claim + add: counted as a fee and as invested, so it nets out (its value is in the position).
 */
export interface LedgerTotals {
  /** Lamports. */
  in: number;
  out: number;
  fee: number;
}

export interface LedgerPool {
  binStep: number;
  /** Which side is SOL. */
  solSide: "x" | "y";
}


const big = (v: unknown) => Number(typeof v === "bigint" ? v : BigInt(String(v ?? 0)));

function valueSol(x: number, y: number, binId: number, pool: LedgerPool) {
  const p = binPrice(binId, pool.binStep);
  return pool.solSide === "y" ? y + x * p : x + y / p;
}

/**
 * Flows of one position in one transaction. `fallbackBin` prices events that carry no active bin (old ClaimFee
 * without a ClaimFee2 next to it). claim_fee2 emits BOTH ClaimFee and ClaimFee2 with the same amounts: only one counts.
 */
export function ledgerOfTx(decoded: Decoded[], position: string, pool: LedgerPool, fallbackBin: number): LedgerTotals {
  const t: LedgerTotals = { in: 0, out: 0, fee: 0 };
  const evs = decoded.filter((d) => d.kind === "event" && d.protocol === "dlmm" && d.data.position === position) as Extract<Decoded, { kind: "event" }>[];
  const hasClaim2 = evs.some((e) => e.name === "ClaimFee2");
  let bin = fallbackBin;
  for (const e of evs) if (typeof e.data.active_bin_id === "number") bin = e.data.active_bin_id;
  for (const e of evs) {
    const d = e.data;
    const at = typeof d.active_bin_id === "number" ? d.active_bin_id : bin;
    const amounts = (d.amounts as unknown[] | undefined) ?? [];
    switch (e.name) {
      case "AddLiquidity":
        t.in += valueSol(big(amounts[0]), big(amounts[1]), at, pool);
        break;
      case "RemoveLiquidity":
        t.out += valueSol(big(amounts[0]), big(amounts[1]), at, pool);
        break;
      case "ClaimFee2":
        t.fee += valueSol(big(d.fee_x), big(d.fee_y), at, pool);
        break;
      case "ClaimFee":
        if (!hasClaim2) t.fee += valueSol(big(d.fee_x), big(d.fee_y), at, pool);
        break;
      case "Rebalancing":
        t.in += valueSol(big(d.x_added_amount), big(d.y_added_amount), at, pool);
        t.out += valueSol(big(d.x_withdrawn_amount), big(d.y_withdrawn_amount), at, pool);
        t.fee += valueSol(big(d.x_fee_amount), big(d.y_fee_amount), at, pool);
        break;
    }
  }
  return t;
}

/**
 * Capital actually at work, tx by tx in time order: net = Σ (in − out − fee claimed), peak = its highest value.
 * A flip (remove token, add it back above price), a back flip and a compound (claim + add) leave net about where it
 * was, so `peak` stays the money really put in, while Σ in counts every re-add again (ETHCH 9.99, PLEDGY 3.50 SOL
 * for a 0.5 SOL position). Claimed fees lower net: profit taken out is not capital.
 */
export interface LedgerCapital {
  /** Lamports. */
  net: number;
  peak: number;
}

export function stepCapital(c: LedgerCapital, t: LedgerTotals): LedgerCapital {
  const net = c.net + t.in - t.out - t.fee;
  return { net, peak: Math.max(c.peak, net) };
}

/** What PnL % is measured against: the peak capital once known, else Σ in (old ledgers before a rebuild). */
export function ledgerInvested(L: { in: number; peak?: number | null }): number {
  return typeof L.peak === "number" && L.peak > 0 ? L.peak : L.in;
}

export function addLedger(a: LedgerTotals, b: LedgerTotals): LedgerTotals {
  return { in: a.in + b.in, out: a.out + b.out, fee: a.fee + b.fee };
}
