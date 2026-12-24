import { and, eq, isNotNull } from "drizzle-orm";
import { addLedger, decodeMeteoraTx, ledgerOfTx, SolanaRpc, stepCapital, type DlmmTxBuilder, type LedgerCapital, type LedgerTotals, type Logger } from "@binflip/core";
import { schema, type Db } from "@binflip/db";

const WSOL = "So11111111111111111111111111111111111111112";
/** Open positions are re-read this often; closed ones once more after they close, then never again. */
const OPEN_EVERY_MS = 2 * 60_000;
const SETTLE_MS = 60_000;
const PER_TICK = 15;

/** Positions whose sync failed: not retried before `until` (1, 2, 4… up to 30 min), so one bad account can't eat every run. */
const failures = new Map<string, { n: number; until: number }>();
export function backoffMs(n: number) {
  return Math.min(30 * 60_000, 60_000 * 2 ** Math.max(0, n - 1));
}

type Ledger = NonNullable<(typeof schema.positions.$inferSelect)["ledger"]>;

/**
 * Live DLMM positions: read every transaction of our position account and total what went in, what came out and
 * the fees claimed, from the program's own events (LP Agent's numbers). Incremental per account (`sigs`).
 */
export async function syncLedgers(db: Db, rpc: SolanaRpc, builder: DlmmTxBuilder, log: Logger, now = Date.now()) {
  const rows = await db
    .select()
    .from(schema.positions)
    .where(and(eq(schema.positions.dryRun, false), eq(schema.positions.protocol, "dlmm"), isNotNull(schema.positions.ourPosition)));
  const due = rows
    .filter((p) => (failures.get(p.id)?.until ?? 0) <= now)
    .filter((p) => {
      const at = p.ledger?.at ?? 0;
      if (needsRebuild(p.ledger)) return true;
      if (p.state === "CLOSED") return !p.ledger || (p.closedAt !== null && at < p.closedAt.getTime() + SETTLE_MS && now - p.closedAt.getTime() > SETTLE_MS);
      return now - at > OPEN_EVERY_MS;
    })
    // Open positions first (their numbers are on screen and feed TP/SL), then the oldest sync.
    .sort((a, b) => Number(a.state === "CLOSED") - Number(b.state === "CLOSED") || (a.ledger?.at ?? 0) - (b.ledger?.at ?? 0))
    .slice(0, PER_TICK);

  for (const p of due) {
    try {
      let binStep = p.binStep;
      let mintX = p.mintX;
      let fallbackBin = p.activeBinId;
      if (binStep === null || mintX === null || fallbackBin === null) {
        const info = await builder.poolInfo(p.pool);
        binStep = info.binStep;
        mintX = info.mintX;
        fallbackBin = info.activeBinId;
      }
      const pool = { binStep, solSide: mintX === WSOL ? ("x" as const) : ("y" as const) };
      const prev: Ledger = p.ledger ?? { in: 0, out: 0, fee: 0, sigs: {}, at: 0 };
      // A ledger from before peak capital was tracked is read again from the start (same accounts).
      const rebuild = needsRebuild(p.ledger);
      let totals: LedgerTotals = rebuild ? { in: 0, out: 0, fee: 0 } : { in: prev.in, out: prev.out, fee: prev.fee };
      let capital: LedgerCapital = rebuild ? { net: 0, peak: 0 } : { net: prev.net ?? 0, peak: prev.peak ?? 0 };
      const sigs: Record<string, string> = rebuild ? {} : { ...prev.sigs };
      for (const account of new Set([...Object.keys(prev.sigs), p.ourPosition!])) {
        const fresh = await newSignatures(rpc, account, sigs[account]);
        for (const s of fresh) {
          const tx = await rpc.getTransaction(s);
          if (!tx) throw new Error(`transaction ${s} not available yet`);
          if (tx.meta && !tx.meta.err) {
            const t = ledgerOfTx(decodeMeteoraTx(tx), account, pool, fallbackBin);
            totals = addLedger(totals, t);
            capital = stepCapital(capital, t);
          }
          sigs[account] = s;
        }
      }
      await db
        .update(schema.positions)
        .set({ ledger: { ...totals, ...capital, sigs, at: rebuild && prev.at ? Math.max(prev.at, now) : now } })
        .where(eq(schema.positions.id, p.id));
      failures.delete(p.id);
    } catch (err) {
      const n = (failures.get(p.id)?.n ?? 0) + 1;
      failures.set(p.id, { n, until: Date.now() + backoffMs(n) });
      log.warn({ position: p.id, err: (err as Error).message, retryInMs: backoffMs(n) }, "ledger sync failed");
    }
  }
}

/** Signatures after `last`, oldest first (all pages). */
/** Ledgers written before peak capital was tracked (they only have Σ in / out / fee). */
export function needsRebuild(L: { peak?: number } | null | undefined): boolean {
  return !!L && typeof L.peak !== "number";
}

async function newSignatures(rpc: SolanaRpc, account: string, last: string | undefined): Promise<string[]> {
  const out: string[] = [];
  let before: string | undefined;
  for (let page = 0; page < 20; page++) {
    const batch = await rpc.getSignaturesForAddress(account, { limit: 1000, ...(last ? { until: last } : {}), ...(before ? { before } : {}) });
    out.push(...batch.map((b) => b.signature));
    if (batch.length < 1000) break;
    before = batch[batch.length - 1]!.signature;
  }
  return out.reverse();
}

