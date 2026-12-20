import { and, eq, gt, inArray, max } from "drizzle-orm";
import type { Db } from "./client.js";
import { txs } from "./schema.js";

/** Kinds of our own transactions that change what is inside a position. */
const MOVING = ["open", "add", "remove", "rebalance", "close", "flip", "reshape", "compound", "claim"] as const;
/** A transaction still planned/submitted after this long is a stuck record, not work in flight. */
const IN_FLIGHT_MS = 30 * 60_000;

export interface PositionActivity {
  /** Something is being sent for this position right now (or very recently started and unfinished). */
  busy: boolean;
  /** When the last of our transactions on this position finished. */
  lastActionAt: Date | null;
}

/**
 * Exits must not act while a transaction of the position is in flight (mid-flip the token sits in the wallet,
 * so the position looks like it lost it), nor on the first reads right after one (RPC lag).
 */
export async function positionActivity(db: Db, positionId: string, now = new Date()): Promise<PositionActivity> {
  const [busy] = await db
    .select({ id: txs.id })
    .from(txs)
    .where(
      and(
        eq(txs.positionId, positionId),
        eq(txs.dryRun, false),
        inArray(txs.status, ["planned", "submitted"]),
        // Through the column (not a raw sql param): postgres-js cannot serialize a raw Date and the query failed.
        gt(txs.updatedAt, new Date(now.getTime() - IN_FLIGHT_MS)),
      ),
    )
    .limit(1);
  const [last] = await db
    .select({ at: max(txs.updatedAt) })
    .from(txs)
    .where(and(eq(txs.positionId, positionId), eq(txs.dryRun, false), eq(txs.status, "confirmed"), inArray(txs.kind, [...MOVING])));
  return { busy: !!busy, lastActionAt: last?.at ?? null };
}
