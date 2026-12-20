import { PublicKey } from "@solana/web3.js";
import type { Queue } from "bullmq";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { JupiterClient, SWAPBACK_MAX_ATTEMPTS, TOKEN_2022_PROGRAM, WSOL_MINT, type DlmmTxBuilder, type Logger, type SwapBackJob } from "@binflip/core";
import { schema, type Db } from "@binflip/db";

const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", TOKEN_2022_PROGRAM];
/** A close's own swap-back runs first; only tokens still there this long after the last close are picked up. */
export const STRANDED_SETTLE_MS = 30 * 60_000;
/** Dust is not worth a swap (and Jupiter has no route for it). */
export const STRANDED_MIN_LAMPORTS = 1_000_000;

export type StrandedCheck =
  | { sell: true }
  | { sell: false; why: "not_ours" | "position_open" | "settling" | "sale_running" | "dust" | "no_value" };

/**
 * Pure rule: sell a token left in the agent wallet only if it came from one of our positions, none of them is
 * still open (an open one may need it: a flip or auto-rebalance between steps), the last close is 30+ minutes
 * old (the close's own swap-back goes first), no sale of it is running, and it is worth at least 0.001 SOL.
 */
export function strandedCheck(p: {
  positions: Array<{ state: string; closedAt: Date | null }>;
  saleRunning: boolean;
  valueLamports: number | null;
  now: number;
}): StrandedCheck {
  if (!p.positions.length) return { sell: false, why: "not_ours" };
  if (p.positions.some((x) => x.state !== "CLOSED")) return { sell: false, why: "position_open" };
  const lastClose = Math.max(...p.positions.map((x) => x.closedAt?.getTime() ?? 0));
  if (p.now - lastClose < STRANDED_SETTLE_MS) return { sell: false, why: "settling" };
  if (p.saleRunning) return { sell: false, why: "sale_running" };
  if (p.valueLamports === null) return { sell: false, why: "no_value" };
  if (p.valueLamports < STRANDED_MIN_LAMPORTS) return { sell: false, why: "dust" };
  return { sell: true };
}

const jupiter = new JupiterClient();

/**
 * Tokens left in the agent wallet from our own positions (a swap-back that sold only part, a sale that gave up,
 * an interrupted step) are sold back to SOL automatically, retried until sold (same queue as exits: Jupiter
 * first, then the pool, every attempt). Tokens the bot never LP'd in are never touched.
 */
export async function sellStrandedTokens(db: Db, builder: DlmmTxBuilder, swapback: Queue<SwapBackJob>, log: Logger, notify: (userId: string, text: string) => Promise<void>) {
  await fillMissingMints(db, builder, log);
  const wallets = await db.select().from(schema.agentWallets);
  for (const w of wallets) {
    const owner = new PublicKey(w.publicKey);
    const held = new Map<string, bigint>();
    for (const programId of TOKEN_PROGRAMS) {
      const res = await builder.connection.getParsedTokenAccountsByOwner(owner, { programId: new PublicKey(programId) });
      for (const a of res.value) {
        const info = (a.account.data as { parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string } } } }).parsed?.info;
        if (!info?.mint || info.mint === WSOL_MINT) continue;
        const amt = BigInt(info.tokenAmount?.amount ?? "0");
        if (amt > 0n) held.set(info.mint, (held.get(info.mint) ?? 0n) + amt);
      }
    }
    for (const [mint, amount] of held) {
      try {
        const rows = await db
          .select()
          .from(schema.positions)
          .where(and(eq(schema.positions.userId, w.userId), eq(schema.positions.dryRun, false), or(eq(schema.positions.mintX, mint), eq(schema.positions.mintY, mint))))
          .orderBy(desc(schema.positions.createdAt));
        const pre = strandedCheck({ positions: rows, saleRunning: false, valueLamports: Number.MAX_SAFE_INTEGER, now: Date.now() });
        if (!pre.sell) continue;
        const running = await db
          .select({ id: schema.txs.id })
          .from(schema.txs)
          .where(
            and(
              eq(schema.txs.userId, w.userId),
              eq(schema.txs.kind, "swap"),
              inArray(schema.txs.status, ["planned", "submitted"]),
              or(inArray(schema.txs.positionId, rows.map((p) => p.id)), sql`${schema.txs.plan}->>'mint' = ${mint}`),
            ),
          )
          .limit(1);
        const dlmm = rows.find((p) => p.protocol === "dlmm");
        const value = running.length ? null : await valueOf(builder, mint, amount, dlmm?.pool ?? null);
        const check = strandedCheck({ positions: rows, saleRunning: running.length > 0, valueLamports: value, now: Date.now() });
        if (!check.sell) continue;
        // One attempt chain per mint per day; the running-sale check prevents doubles within it.
        const key = `stranded_${mint}_${new Date().toISOString().slice(0, 10)}`;
        const pool = dlmm?.pool ?? "";
        const [row] = await db
          .insert(schema.txs)
          .values({ userId: w.userId, positionId: rows[0]!.id, idempotencyKey: `swap_${key}`, kind: "swap", status: "planned", reason: "stranded_tokens", dryRun: false, tokenDelta: (-amount).toString(), plan: { mint, pool, remaining: amount.toString() } as never })
          .onConflictDoNothing()
          .returning({ id: schema.txs.id });
        if (!row) continue;
        await swapback.add(
          "swapback",
          { userId: w.userId, key, leaderEventId: null, positionId: rows[0]!.id, txId: row.id, mint, pool, amount: amount.toString(), label: mint.slice(0, 6) },
          { jobId: `swap_${key}`, attempts: SWAPBACK_MAX_ATTEMPTS, backoff: { type: "custom" }, removeOnComplete: { age: 7 * 86_400 } },
        );
        log.info({ mint, amount: amount.toString(), valueSol: value! / 1e9 }, "stranded tokens queued for sale");
        await notify(w.userId, `🔁 Bot cüzdanında satılmamış token bulundu (${mint.slice(0, 6)}…, ≈${(value! / 1e9).toFixed(4)} SOL). SOL'e satılana kadar otomatik denenecek.`);
      } catch (err) {
        log.warn({ mint, err: (err as Error).message }, "stranded token check failed");
      }
    }
  }
}

/** Value in lamports: the DLMM pool's active price, else a Jupiter quote (DAMM V2 / DLMM Pro tokens). */
async function valueOf(builder: DlmmTxBuilder, mint: string, amount: bigint, pool: string | null): Promise<number | null> {
  if (pool) {
    const info = await builder.poolInfo(pool).catch(() => null);
    if (info) {
      const price = Math.pow(1 + info.binStep / 10_000, info.activeBinId);
      return info.solIsY ? Number(amount) * price : Number(amount) / price;
    }
  }
  const q = await jupiter.quoteToSol(mint, amount, 300).catch(() => null);
  return q ? Number(q.outAmount) : null;
}

/** Live DLMM rows closed before any read have no mints: read them from the pool so their tokens are known as ours. */
async function fillMissingMints(db: Db, builder: DlmmTxBuilder, log: Logger) {
  const rows = await db
    .select({ id: schema.positions.id, pool: schema.positions.pool })
    .from(schema.positions)
    .where(and(eq(schema.positions.dryRun, false), eq(schema.positions.protocol, "dlmm"), isNull(schema.positions.mintX)))
    .limit(50);
  for (const r of rows) {
    const info = await builder.poolInfo(r.pool).catch(() => null);
    if (!info) continue;
    await db.update(schema.positions).set({ mintX: info.mintX, mintY: info.mintY }).where(eq(schema.positions.id, r.id));
  }
  if (rows.length) log.info({ count: rows.length }, "filled missing position mints");
}
