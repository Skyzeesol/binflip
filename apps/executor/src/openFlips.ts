import { and, eq, inArray } from "drizzle-orm";
import { schema, type Db } from "@binflip/db";
import type { FlipProgress } from "./flipSteps.js";

/**
 * Token an unfinished down flip took out of the position and never put back (its add failed or was
 * still pending). Pure: from the flip records' saved progress.
 */
export function heldByOpenFlips(plans: unknown[]): bigint {
  let total = 0n;
  for (const raw of plans) {
    const p = raw as Partial<FlipProgress> | null;
    if (!p || p.stage !== "removed" || (p.withdraw?.side ?? "x") !== "x" || !p.received) continue;
    try {
      const v = BigInt(p.received);
      if (v > 0n) total += v;
    } catch {
      /* malformed record: the stranded-token scan still catches it */
    }
  }
  return total;
}

/**
 * The position is closing: its unfinished flips can never finish. Returns the token they hold in the
 * wallet (to be sold with the close's own token) and marks them failed, so no resume tries to add it.
 * A flip whose token amount was not yet reconciled is left to the stranded-token scan (30 min).
 */
export async function abandonOpenFlips(db: Db, positionId: string): Promise<bigint> {
  const open = await db
    .select({ id: schema.txs.id, plan: schema.txs.plan })
    .from(schema.txs)
    .where(and(eq(schema.txs.positionId, positionId), eq(schema.txs.kind, "flip"), inArray(schema.txs.status, ["planned", "submitted"])));
  if (open.length === 0) return 0n;
  const held = heldByOpenFlips(open.map((r) => r.plan));
  await db
    .update(schema.txs)
    .set({ status: "failed", reason: "flip_abandoned_position_closed", updatedAt: new Date() })
    .where(inArray(schema.txs.id, open.map((r) => r.id)));
  return held;
}
