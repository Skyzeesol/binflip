import { ledgerInvested } from "../meteora/ledger.js";
import type { DlmmTxBuilder } from "../meteora/dlmmTx.js";
import type { ManagedPosition } from "./manage.js";

/** The subset of a positions row needed to model a live position. */
export interface LivePositionRow {
  pool: string;
  ourPosition: string | null;
  depositedSol: bigint;
  peakValue: string | null;
  entryActiveBinId: number | null;
  lastFlipBinId: number | null;
  /** Fees claimed so far (SOL, numeric string) and the part of them put back into the position. */
  claimedFeeSol?: string | null;
  compoundedFeeSol?: string | null;
  /** Value taken out by partial removes / moves (SOL). NULL = not measured (legacy): see `pnlBasis`. */
  withdrawnSol?: string | null;
  /** Flows read from the position's own transactions (lamports), synced by the manager. */
  ledger?: { in: number; out: number; fee: number; at: number; peak?: number } | null;
}

/**
 * What PnL is measured against: `deposited` (lamports) and `takenOut` (lamports that left the position and are
 * ours: claimed − compounded fees + withdrawn). null = unknown: then TP/SL must not act (an unmeasured 50%
 * remove would look like a −50% loss and fire the stop loss).
 *
 * Legacy rows with an unmeasured withdrawal fall back to the chain ledger, but only a ledger synced after the
 * last action on the position (`lastActionAt`), otherwise it may miss that action.
 */
export function pnlBasis(row: LivePositionRow, lastActionAt: Date | null): { deposited: number; takenOut: number } | null {
  if (row.withdrawnSol !== null) return { deposited: Number(row.depositedSol), takenOut: feesTakenOutLamports(row) };
  const L = row.ledger;
  // Peak capital as the base, Σ in minus it as re-added money taken back out (same PnL, honest %).
  if (L && L.in > 0 && (!lastActionAt || L.at > lastActionAt.getTime())) {
    const deposited = ledgerInvested(L);
    return { deposited, takenOut: L.out + L.fee - (L.in - deposited) };
  }
  return null;
}

/**
 * Fees that LEFT the position (claimed to the wallet / sold to SOL), in lamports. They count toward PnL
 * (the panel counts them too); compounded fees went back in and are already inside the bins' value.
 */
export function feesTakenOutLamports(row: Pick<LivePositionRow, "claimedFeeSol" | "compoundedFeeSol" | "withdrawnSol">): number {
  const claimed = Number(row.claimedFeeSol ?? 0);
  const compounded = Number(row.compoundedFeeSol ?? 0);
  // Liquidity a partial remove / move took out is ours too: without it a 50% leader remove looks like a 50% loss.
  const withdrawn = Number(row.withdrawnSol ?? 0);
  return Math.max(0, Math.round((claimed - compounded + withdrawn) * 1e9));
}

/** Position value in lamports at the current price (bins only, no fees). SOL-as-Y pools. */
export async function dlmmPositionValueLamports(builder: DlmmTxBuilder, pool: string, position: string): Promise<number> {
  const [info, pb] = await Promise.all([builder.poolInfo(pool), builder.positionBins(pool, position)]);
  const px = Math.pow(1 + info.binStep / 10_000, info.activeBinId);
  return pb.bins.reduce((s, b) => s + b.y + b.x * px, 0);
}

/**
 * Read a live position from chain into the engine's model. Unclaimed fees count as value (they are ours),
 * and so do fees already claimed out of the position (they are profit of this position, e.g. "always sell").
 * SOL-as-Y pools only (checked by the caller via poolInfo.solIsY).
 */
export async function readLivePosition(
  builder: DlmmTxBuilder,
  row: LivePositionRow,
  lastActionAt: Date | null = null,
): Promise<{ state: ManagedPosition; activeId: number; binStep: number; feeX: bigint; feeY: bigint; pnlKnown: boolean }> {
  if (!row.ourPosition) throw new Error("position has no on-chain address");
  const info = await builder.poolInfo(row.pool);
  const pb = await builder.positionBins(row.pool, row.ourPosition);
  const basis = pnlBasis(row, lastActionAt);
  const deposited = basis ? basis.deposited : Number(row.depositedSol);
  const peak = row.peakValue ? Number(row.peakValue) * 1e9 : deposited;
  const unclaimedY = Number(pb.feeY) + Number(pb.feeX) * Math.pow(1 + info.binStep / 10_000, info.activeBinId);
  return {
    activeId: info.activeBinId,
    binStep: info.binStep,
    feeX: pb.feeX,
    feeY: pb.feeY,
    pnlKnown: basis !== null,
    state: {
      bins: pb.bins,
      activeId: info.activeBinId,
      binStep: info.binStep,
      depositedY: deposited,
      claimedFeesY: unclaimedY + (basis ? basis.takenOut : feesTakenOutLamports(row)),
      peakY: peak,
      entryActiveId: row.entryActiveBinId ?? info.activeBinId,
      lastFlipActiveId: row.lastFlipBinId,
      lowerBinId: pb.lower,
      upperBinId: pb.upper,
    },
  };
}

/** Realized PnL of a closed position in lamports (same as the panel's portfolioMath.positionMetrics); used by fund protection; null = unknown. */
export function closedPnlLamports(p: {
  closedAt: Date | null;
  depositedSol: bigint;
  currentValueSol: string | null;
  withdrawnSol: string | null;
  claimedFeeSol: string | null;
  compoundedFeeSol: string | null;
  ledger: unknown;
}): bigint | null {
  const L = p.ledger as { in: number; out: number; fee: number; at: number } | null;
  if (L && L.in > 0 && p.closedAt && L.at >= p.closedAt.getTime()) return BigInt(Math.round(L.out + L.fee - L.in));
  if (p.currentValueSol === null || p.withdrawnSol === null || p.depositedSol <= 0n) return null;
  const sol = Number(p.currentValueSol) + Number(p.withdrawnSol) + Number(p.claimedFeeSol ?? 0) - Number(p.compoundedFeeSol ?? 0);
  return BigInt(Math.round(sol * 1e9)) - p.depositedSol;
}
