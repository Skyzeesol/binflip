import { Queue, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { and, eq } from "drizzle-orm";
import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  JupiterClient,
  NoRouteError,
  QUEUES,
  SWAPBACK_MAX_ATTEMPTS,
  leaderSoldKey,
  swapBackDelayMs,
  sweepAmount,
  type Config,
  type DlmmTxBuilder,
  type Logger,
  type NotificationJob,
  type SwapBackJob,
  type TxSender,
} from "@binflip/core";
import { schema, type Db } from "@binflip/db";

/**
 * Sells tokens that came out of a copied remove/close back to SOL, like LP
 * Agent's "swap back": Jupiter first, then the same DLMM pool, retried with
 * backoff (30s → 15 min cap) until sold. Never sells more than this event
 * produced, and re-checks the last signature and the balance before every
 * attempt so a token is never sold twice.
 */
export function startSwapBack(p: {
  db: Db;
  connection: Redis;
  builder: DlmmTxBuilder;
  sender: TxSender;
  publicKey: string;
  config: Config;
  log: Logger;
  notifications: Queue<NotificationJob>;
}) {
  const { db, builder, sender, config, log, notifications } = p;
  const jupiter = new JupiterClient();
  const queue = new Queue<SwapBackJob>(QUEUES.SWAPBACK, { connection: p.connection });
  const notify = (userId: string, text: string) => notifications.add("notify", { userId, text, kind: /süpür/i.test(text) ? "sweep" : "swap" }, { removeOnComplete: 1000 });
  const update = (id: string, v: Partial<typeof schema.txs.$inferInsert>) => db.update(schema.txs).set(v).where(eq(schema.txs.id, id));

  const worker = new Worker<SwapBackJob>(
    QUEUES.SWAPBACK,
    async (job: Job<SwapBackJob>) => {
      const j = job.data;
      const [row] = await db.select().from(schema.txs).where(eq(schema.txs.id, j.txId));
      if (!row || row.status === "confirmed" || row.status === "skipped") return { done: true };

      // A previous attempt broadcast something: find out what happened first.
      if (row.signature) {
        const st = await sender.status(row.signature);
        if (st === "confirmed") {
          await update(row.id, { status: "confirmed", reason: null });
          return { done: true, recovered: row.signature };
        }
      }

      const balance = await builder.tokenBalance(j.mint);
      // A Smart Token Retention re-add may have used part of the kept tokens.
      const remaining = (row.plan as { remaining?: string } | null)?.remaining;
      const amount = minBig(remaining !== undefined ? BigInt(remaining) : BigInt(j.amount), balance);
      if (amount <= 0n) {
        await update(row.id, { status: "skipped", reason: "no_tokens_left" });
        return { done: true };
      }

      const slippageBps = await userSlippage(db, j.userId);
      const onSignature = async (sig: string) => void (await update(row.id, { status: "submitted", signature: sig }));
      let route = "jupiter";
      let outLamports: bigint;
      let sold = amount;
      try {
        const q = await jupiter.quoteToSol(j.mint, amount, slippageBps);
        const { tx, lastValidBlockHeight } = await jupiter.buildSwap(q, p.publicKey, 2_000_000);
        await sender.sendVersioned(tx, lastValidBlockHeight, { onSignature });
        outLamports = BigInt(q.outAmount);
        route = `jupiter (${q.routePlan.map((r) => r.swapInfo.label).join(" > ")})`;
      } catch (jupErr) {
        // No route on Jupiter (or Jupiter down): fall back to the pool we LP'd in.
        log.warn({ err: (jupErr as Error).message, noRoute: jupErr instanceof NoRouteError }, "jupiter swap failed, trying pool");
        if (!j.pool) throw jupErr;
        const q = await builder.swapTokenToSol({ pool: j.pool, amount, slippageBps });
        if (!q || q.inAmount <= 0n) throw new Error("pool has no liquidity for this swap");
        await sender.send(q.built.txs[0]!, [], { priorityMicroLamports: config.PRIORITY_FEE_MICROLAMPORTS, onSignature });
        outLamports = q.outLamports;
        sold = q.inAmount;
        route = "DLMM havuzu";
      }

      const prevSol = row.solDelta ?? 0n;
      const prevTokens = (row.plan as { soldSoFar?: string } | null)?.soldSoFar;
      const out = saleOutcome(amount, sold, prevTokens ? BigInt(prevTokens) : 0n);
      const soldSoFar = out.soldSoFar;
      if (!out.done) {
        // The pool filled only part of the sale: record it and keep retrying the rest (it used to be marked
        // confirmed with the whole amount, leaving the rest in the wallet with nothing selling it).
        const rest = out.rest;
        await update(row.id, {
          status: "planned",
          reason: "tokens_left_retrying",
          signature: null,
          solDelta: prevSol + outLamports,
          plan: { ...((row.plan as object | null) ?? {}), mint: j.mint, pool: j.pool, remaining: rest.toString(), soldSoFar: soldSoFar.toString() } as never,
          attempts: job.attemptsMade + 1,
        });
        await notify(j.userId, `🔁 ${j.label}: token'ın bir kısmı satıldı (~${(Number(outLamports) / 1e9).toFixed(4)} SOL, ${route}); havuzda likidite yetmedi, kalanı tekrar denenecek.`);
        throw new Error(`partial fill: ${rest} left`);
      }

      await update(row.id, { status: "confirmed", reason: j.hold ? "retention_sold" : null, solDelta: prevSol + outLamports, tokenDelta: (-soldSoFar).toString(), attempts: job.attemptsMade + 1 });
      await notify(j.userId, `🔁 ${j.label}: token → ~${(Number(outLamports) / 1e9).toFixed(4)} SOL (${route})${job.attemptsMade ? `, ${job.attemptsMade + 1}. denemede` : ""}`);
      await sweep(j);
      return { sold: soldSoFar.toString(), route };
    },
    {
      connection: p.connection,
      concurrency: 1,
      settings: { backoffStrategy: (attemptsMade: number) => swapBackDelayMs(attemptsMade) },
    },
  );

  worker.on("failed", async (job, err) => {
    if (!job) return;
    // Out of attempts: mark it failed, so the stranded-token check (manager) starts a new sale later instead of
    // seeing a sale that is still "running" forever.
    const gaveUp = job.attemptsMade >= (job.opts.attempts ?? 1);
    await update(job.data.txId, { status: gaveUp ? "failed" : "planned", reason: gaveUp ? "tokens_left_gave_up" : "tokens_left_retrying", error: err.message.slice(0, 2000), attempts: job.attemptsMade });
    log.warn({ attempt: job.attemptsMade, err: err.message }, "swap back failed, will retry");
    if (job.attemptsMade === 1 && !err.message.startsWith("partial fill")) {
      await notify(job.data.userId, `⚠️ ${job.data.label}: token SOL'e çevrilemedi (${err.message.slice(0, 100)}). Satılana kadar tekrar denenecek.`);
    }
  });

  async function sweep(j: SwapBackJob) {
    if (!config.SWEEP_TO_ADDRESS) return;
    const balance = BigInt(await builder.connection.getBalance(new PublicKey(p.publicKey)));
    const amount = sweepAmount(balance, BigInt(config.SWEEP_KEEP_LAMPORTS), BigInt(config.SWEEP_MIN_LAMPORTS));
    if (!amount) return;
    const [row] = await db
      .insert(schema.txs)
      .values({ userId: j.userId, leaderEventId: j.leaderEventId, positionId: j.positionId, idempotencyKey: `sweep_${j.key}`, kind: "swap", status: "planned", reason: "profit_sweep", dryRun: false, solDelta: -amount })
      .onConflictDoNothing()
      .returning({ id: schema.txs.id });
    if (!row) return;
    try {
      const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: new PublicKey(p.publicKey), toPubkey: new PublicKey(config.SWEEP_TO_ADDRESS), lamports: amount }));
      await sender.send(tx, [], { priorityMicroLamports: config.PRIORITY_FEE_MICROLAMPORTS, onSignature: async (sig) => void (await update(row.id, { status: "submitted", signature: sig })) });
      await update(row.id, { status: "confirmed" });
      await notify(j.userId, `💸 ${(Number(amount) / 1e9).toFixed(4)} SOL ana cüzdana süpürüldü`);
    } catch (err) {
      await update(row.id, { status: "failed", error: (err as Error).message.slice(0, 2000) });
    }
  }

  async function heldRows(userId: string, mint: string) {
    const rows = await db.select().from(schema.txs).where(and(eq(schema.txs.userId, userId), eq(schema.txs.kind, "swap"), eq(schema.txs.status, "planned"), eq(schema.txs.reason, "holding")));
    return rows.filter((r) => (r.plan as { mint?: string } | null)?.mint === mint);
  }

  /**
   * Smart Token Retention early-sell conditions (LP Agent): price drops more than X%,
   * the leader sells the token, or retention is turned off / the copy paused or stopped.
   */
  const watch = setInterval(() => {
    void (async () => {
      const held = await queue.getDelayed(0, 200);
      for (const job of held) {
        const h = job.data.hold;
        if (!h) continue;
        // Only sales still in their hold time: a sale already promoted (early sell, "sell now") or waiting out a
        // retry backoff is also a delayed job, and re-promoting it every 10 s spammed "erken satılıyor" (28 Dec).
        const [row] = await db.select({ status: schema.txs.status, reason: schema.txs.reason }).from(schema.txs).where(eq(schema.txs.id, job.data.txId));
        if (!stillHolding(row)) continue;
        let why: string | null = null;
        const [l] = await db.select().from(schema.leaders).where(eq(schema.leaders.id, h.leaderId));
        const [cs] = l ? await db.select().from(schema.copySettings).where(eq(schema.copySettings.leaderId, l.id)) : [];
        if (!l) why = "kopya durduruldu";
        else if (l.status === "paused") why = "kopya duraklatıldı";
        else if (!cs?.smartTokenRetention) why = "token tutma kapatıldı";
        if (!why && h.sellOnLeaderSell && (await p.connection.exists(leaderSoldKey(h.leaderAddress, job.data.mint)))) why = "lider token'ı sattı";
        if (!why) {
          const info = await builder.poolInfo(job.data.pool).catch(() => null);
          if (info) {
            const px = Math.pow(1 + info.binStep / 10_000, info.activeBinId);
            const price = info.solIsY ? px : 1 / px;
            if (price < h.startPriceLamports * (1 - h.sellOnDropBps / 10_000)) why = `fiyat %${((1 - price / h.startPriceLamports) * 100).toFixed(1)} düştü`;
          }
        }
        if (why) {
          await update(job.data.txId, { reason: "holding_early_sell" });
          await job.promote();
          await notify(job.data.userId, `⏩ ${job.data.label}: tutulan token erken satılıyor (${why}).`);
        }
      }
    })().catch((err) => log.warn({ err: (err as Error).message }, "retention watch failed"));
  }, 10_000);

  return {
    /** Enqueue a swap-back; idempotent per leader event. */
    async enqueue(j: Omit<SwapBackJob, "txId">) {
      const [row] = await db
        .insert(schema.txs)
        .values({
          userId: j.userId,
          leaderEventId: j.leaderEventId,
          positionId: j.positionId,
          idempotencyKey: `swap_${j.key}`,
          kind: "swap",
          status: "planned",
          dryRun: false,
          tokenDelta: (-BigInt(j.amount)).toString(),
          ...(j.hold ? { reason: "holding", plan: { mint: j.mint, pool: j.pool, remaining: j.amount, holdUntil: new Date(j.hold.untilMs).toISOString() } as never } : {}),
        })
        .onConflictDoNothing()
        .returning({ id: schema.txs.id });
      if (!row) return;
      await queue.add("swapback", { ...j, txId: row.id }, {
        jobId: `swap_${j.key}`,
        ...(j.hold ? { delay: Math.max(0, j.hold.untilMs - Date.now()) } : {}),
        attempts: SWAPBACK_MAX_ATTEMPTS,
        backoff: { type: "custom" },
        removeOnComplete: { age: 7 * 86_400 },
      });
    },
    sweepAfterClose: sweep,
    /** Kept tokens of `mint` still on hold for this user (Smart Token Retention). */
    heldAmount: async (userId: string, mint: string) => (await heldRows(userId, mint)).reduce((s, r) => s + BigInt((r.plan as { remaining: string }).remaining), 0n),
    /** A re-add uses `amount` of the kept tokens: reduce or cancel the pending sales. Returns what was taken. */
    takeHeld: async (userId: string, mint: string, amount: bigint) => {
      let left = amount;
      for (const r of await heldRows(userId, mint)) {
        if (left <= 0n) break;
        const rem = BigInt((r.plan as { remaining: string }).remaining);
        const use = rem < left ? rem : left;
        left -= use;
        if (rem - use <= 0n) {
          await update(r.id, { status: "skipped", reason: "reused_by_readd", plan: { ...(r.plan as object), remaining: "0" } as never });
          const job = await queue.getJob(r.idempotencyKey);
          await job?.remove().catch(() => undefined);
        } else {
          await update(r.id, { plan: { ...(r.plan as object), remaining: (rem - use).toString() } as never });
        }
      }
      return amount - left;
    },
    /** "Sell now" (panel) or an early-sell condition: run the held sale immediately. */
    sellNow: async (txId: string) => {
      const [r] = await db.select().from(schema.txs).where(eq(schema.txs.id, txId));
      if (!r || r.reason !== "holding") return false;
      const job = await queue.getJob(r.idempotencyKey);
      if (!job || !(await job.isDelayed())) return false;
      await update(r.id, { reason: "holding_sell_now" });
      await job.promote();
      return true;
    },
    close: async () => {
      clearInterval(watch);
      await worker.close();
      await queue.close();
    },
  };
}

async function userSlippage(db: Db, userId: string): Promise<number> {
  const [r] = await db.select({ s: schema.userRiskSettings.slippageBps }).from(schema.userRiskSettings).where(eq(schema.userRiskSettings.userId, userId));
  return r?.s ?? 300;
}

const minBig = (a: bigint, b: bigint) => (a < b ? a : b);

/** After a sale of `sold` out of `amount`: done, or the rest to retry (a pool can fill only part). */
/** A Smart Token Retention sale that is still waiting out its hold time (not yet promoted, sold or dropped). */
export function stillHolding(row: { status: string; reason: string | null } | undefined): boolean {
  return !!row && row.status === "planned" && row.reason === "holding";
}

export function saleOutcome(amount: bigint, sold: bigint, soldBefore: bigint): { done: boolean; rest: bigint; soldSoFar: bigint } {
  const rest = sold >= amount ? 0n : amount - sold;
  return { done: rest === 0n, rest, soldSoFar: soldBefore + sold };
}
