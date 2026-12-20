import { PublicKey } from "@solana/web3.js";
import type { Queue } from "bullmq";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { SWAPBACK_MAX_ATTEMPTS, WSOL_MINT, type DlmmTxBuilder, type Logger, type SwapBackJob } from "@binflip/core";
import { schema, type Db } from "@binflip/db";

const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PQnmo2tw71yJLiH6"];
/** A close's own swap-back runs first; only tokens still there this long after the last close are picked up. */
const SETTLE_MS = 30 * 60_000;
/** Dust is not worth a swap (and Jupiter has no route for it). */
const MIN_VALUE_LAMPORTS = 1_000_000;

/**
 * Tokens left in the agent wallet from our own positions (a swap-back that sold only part, a sale that gave up,
 * an interrupted step) are sold back to SOL automatically, retried until sold (same queue as exits).
 * Only mints of our DLMM positions, none of them still open, last closed 30+ minutes ago, with no sale running.
 * Tokens the bot never LP'd in are never touched.
 */
export async function sellStrandedTokens(db: Db, builder: DlmmTxBuilder, swapback: Queue<SwapBackJob>, log: Logger, notify: (userId: string, text: string) => Promise<void>) {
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
      const rows = await db
        .select()
        .from(schema.positions)
        .where(and(eq(schema.positions.userId, w.userId), eq(schema.positions.dryRun, false), or(eq(schema.positions.mintX, mint), eq(schema.positions.mintY, mint))))
        .orderBy(desc(schema.positions.createdAt));
      if (!rows.length) continue; // not from our LP
      if (rows.some((p) => p.state !== "CLOSED")) continue; // an open position may still need these tokens
      const lastClose = Math.max(...rows.map((p) => p.closedAt?.getTime() ?? 0));
      if (Date.now() - lastClose < SETTLE_MS) continue;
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
      if (running.length) continue;
      const dlmm = rows.find((p) => p.protocol === "dlmm");
      if (!dlmm) continue;
      const info = await builder.poolInfo(dlmm.pool).catch(() => null);
      if (!info) continue;
      const price = Math.pow(1 + info.binStep / 10_000, info.activeBinId);
      const valueLamports = info.solIsY ? Number(amount) * price : Number(amount) / price;
      if (valueLamports < MIN_VALUE_LAMPORTS) continue;
      // One attempt chain per mint per day; the running-sale check above prevents doubles within it.
      const key = `stranded_${mint}_${new Date().toISOString().slice(0, 10)}`;
      const [row] = await db
        .insert(schema.txs)
        .values({ userId: w.userId, positionId: dlmm.id, idempotencyKey: `swap_${key}`, kind: "swap", status: "planned", reason: "stranded_tokens", dryRun: false, tokenDelta: (-amount).toString(), plan: { mint, pool: dlmm.pool, remaining: amount.toString() } as never })
        .onConflictDoNothing()
        .returning({ id: schema.txs.id });
      if (!row) continue;
      await swapback.add(
        "swapback",
        { userId: w.userId, key, leaderEventId: null, positionId: dlmm.id, txId: row.id, mint, pool: dlmm.pool, amount: amount.toString(), label: mint.slice(0, 6) },
        { jobId: `swap_${key}`, attempts: SWAPBACK_MAX_ATTEMPTS, backoff: { type: "custom" }, removeOnComplete: { age: 7 * 86_400 } },
      );
      log.info({ mint, amount: amount.toString(), valueSol: valueLamports / 1e9 }, "stranded tokens queued for sale");
      await notify(w.userId, `🔁 Bot cüzdanında satılmamış token bulundu (${mint.slice(0, 6)}…, ≈${(valueLamports / 1e9).toFixed(4)} SOL). SOL'e satılana kadar otomatik denenecek.`);
    }
  }
}
