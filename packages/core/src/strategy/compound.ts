import { binPrice } from "./bins.js";

export interface CompoundCheck {
  /** Unclaimed fees on chain, raw units (y = SOL lamports, x = token). */
  feeX: bigint;
  feeY: bigint;
  activeId: number;
  binStep: number;
  lastCompoundAt: Date | null;
  openedAt: Date | null;
  /**
   * copy_settings.compound_interval_minutes / positions.compound_minutes: only an on/off flag now
   * (null or ≤ 0 = off). HawkFi has no interval: it compounds whenever the condition is met.
   */
  intervalMinutes: number | null;
  /** Don't compound less than this (lamports): each compound costs several tx fees. */
  minLamports: bigint;
  /** Position width in bins: wide positions take more claim/add transactions (chunks of ~70 bins). */
  widthBins?: number;
  /** Priority fee (micro-lamports per CU) used to estimate what one transaction costs. */
  priorityMicroLamports?: number;
  now?: Date;
}

/** Bins one claim / add transaction covers (SDK chunking). */
const CHUNK_BINS = 70;
/** Compute units of a typical claim / add chunk (mainnet simulations: 80k–450k). */
const CU_PER_TX = 400_000;
/** Fees must be worth at least this many times what moving them costs. */
export const COMPOUND_COST_MULTIPLE = 10;
/** Shortest gap between two compounds of one position: only a guard against retry loops, not a schedule. */
export const COMPOUND_MIN_GAP_MS = 5 * 60_000;

/**
 * What one compound costs in transaction fees (lamports): one claim and up to two adds (SOL below price,
 * token above) per 70-bin chunk, each paying the base fee plus priority on its compute.
 */
export function compoundCostLamports(widthBins: number, priorityMicroLamports: number): number {
  const chunks = Math.max(1, Math.ceil(widthBins / CHUNK_BINS));
  const perTx = 5_000 + Math.ceil((priorityMicroLamports * CU_PER_TX) / 1e6);
  return chunks * 3 * perTx;
}

export type CompoundDecision =
  | { do: "wait"; reason: "off" | "interval" | "below_min"; feesValueY: bigint }
  | { do: "compound"; feesValueY: bigint };

/**
 * HawkFi-style auto-compound / auto-accumulate: no interval — whenever the unclaimed fees are worth
 * more than `minLamports` (and 10× what moving them costs), claim them; a quiet pool never pays fees to move dust.
 */
export function shouldCompound(c: CompoundCheck): CompoundDecision {
  const feesValueY = c.feeY + BigInt(Math.floor(Number(c.feeX) * binPrice(c.activeId, c.binStep)));
  if (c.intervalMinutes === null || c.intervalMinutes <= 0) return { do: "wait", reason: "off", feesValueY };
  const now = (c.now ?? new Date()).getTime();
  const since = (c.lastCompoundAt ?? c.openedAt)?.getTime() ?? 0;
  // No schedule (HawkFi AC/AA have none): compound as soon as the fees are worth it.
  if (now - since < COMPOUND_MIN_GAP_MS) return { do: "wait", reason: "interval", feesValueY };
  // Never move fees worth less than 10× what moving them costs (wide positions take many transactions).
  const costFloor = c.widthBins ? BigInt(COMPOUND_COST_MULTIPLE * compoundCostLamports(c.widthBins, c.priorityMicroLamports ?? 0)) : 0n;
  const min = c.minLamports > costFloor ? c.minLamports : costFloor;
  if (feesValueY < min) return { do: "wait", reason: "below_min", feesValueY };
  return { do: "compound", feesValueY };
}

/**
 * Where compounded fees go back in, inside the position's current range:
 * SOL at or below the active bin, token above it. When there are no bins
 * above price, token fees can't be added single-sided and are sold instead.
 */
export function compoundRanges(lower: number, upper: number, activeId: number) {
  const sol = activeId >= lower ? { from: lower, to: Math.min(upper, activeId) } : null;
  const token = upper > activeId ? { from: Math.max(lower, activeId + 1), to: upper } : null;
  return { sol, token };
}
