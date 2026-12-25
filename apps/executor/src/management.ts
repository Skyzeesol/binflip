import { Queue, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { PublicKey } from "@solana/web3.js";
import { and, eq, sql } from "drizzle-orm";
import {
  QUEUES,
  WSOL_MINT,
  decide,
  flipParamsFrom,
  feesTakenOutLamports,
  readLivePosition,
  NO_EXITS,
  REOPEN_DELAY_MS,
  reopenJob,
  type OpenJob,
  askAbove,
  closeReasonTr,
  advanceExitState,
  exitRulesOf,
  exitStateFrom,
  pnlBps,
  shouldCompound,
  compoundRanges,
  hybridAdds,
  type BuiltTxs,
  type Config,
  type DlmmTxBuilder,
  type DammTxBuilder,
  type DlmmProTxBuilder,
  type ExitRules,
  type Logger,
  type ManagementJob,
  type NotificationJob,
  type TxSender,
} from "@binflip/core";
import { positionActivity, schema, type Db } from "@binflip/db";
import { abandonOpenFlips } from "./openFlips.js";
import type { startSwapBack } from "./swapback.js";
import { runFlip, type FlipProgress } from "./flipSteps.js";
import { DEPOSIT_SLIPPAGE_PCT, StepError, sendRebuilding } from "./deposit.js";

/** Auto-rebalance progress in txs.plan: remove (+close) → open the new range → deposit. */
interface ArProgress {
  stage: "planned" | "removed" | "opened";
  signatures: string[];
  direction?: "up" | "down";
  width?: number;
  shape?: "spot" | "curve" | "bid_ask";
  /** What goes back in: lamports (up) or raw token (down). */
  amount?: string;
  oldPosition?: string;
  newPosition?: string;
  from?: number;
  to?: number;
  /** SOL (lamports) that came out of the old position with the close: bins + claimed SOL fees. */
  solOut?: string;
  /** Raw token that came out (bins + token fees). */
  tokenOut?: string;
}

/**
 * Executes manager decisions on live positions. Every job re-reads the
 * position on chain and re-runs the engine: a stale decision (price moved
 * back, leader already closed) is dropped, never executed.
 *
 * Flip = remove the token bins above price, then add exactly the token that
 * came out above the price. Progress is stored in txs.plan, so a retry after
 * a failed add resumes at the add and never re-removes or sells the token.
 */
export function startManagement(p: {
  db: Db;
  connection: Redis;
  builder: DlmmTxBuilder;
  damm: DammTxBuilder;
  pro: DlmmProTxBuilder;
  sender: TxSender;
  swapback: ReturnType<typeof startSwapBack>;
  config: Config;
  log: Logger;
  notifications: Queue<NotificationJob>;
  serial: <T>(fn: () => Promise<T>) => Promise<T>;
}) {
  const { db, builder, sender, config, log } = p;
  /** Pools without bins (DAMM V2) or with ticks (DLMM Pro): exits, claims and decreases only, no flip/compound. */
  const alt = (protocol: string) =>
    protocol === "dlmm_pro"
      ? {
          name: "DLMM Pro",
          positionValue: (pool: string, position: string) => p.pro.positionValue(pool, position),
          tokenMint: async (pool: string) => {
            const i = await p.pro.poolInfo(pool);
            return i.solIsY ? i.mintX : i.mintY;
          },
          remove: (pool: string, position: string, bps: number, close: boolean) => (close && bps >= 10_000 ? p.pro.close({ pool, position }) : p.pro.removeAll({ pool, position, bps })),
          claim: (pool: string, position: string) => p.pro.claim({ pool, position }),
        }
      : protocol === "damm_v2"
        ? {
            name: "DAMM V2",
            positionValue: (pool: string, position: string) => p.damm.positionValue(pool, position),
            tokenMint: async (pool: string) => {
              const i = await p.damm.poolInfo(pool);
              return i.solIsA ? i.mintB : i.mintA;
            },
            remove: (pool: string, position: string, bps: number, close: boolean) => p.damm.remove({ pool, position, bps, close }),
            claim: (pool: string, position: string) => p.damm.claim({ pool, position }),
          }
        : null;
  const notify = (userId: string, text: string) => p.notifications.add("notify", { userId, text, kind: "manage" }, { removeOnComplete: 1000 });
  const opts = (onSignature: (s: string) => Promise<void>) => ({ priorityMicroLamports: config.PRIORITY_FEE_MICROLAMPORTS, onSignature });

  const opens = new Queue<OpenJob>(QUEUES.OPEN, { connection: p.connection });
  /** AUTO reopen after an exit (see core reopen.ts). Never fails the close. */
  const maybeReopen = async (pos: typeof schema.positions.$inferSelect, reason: string, valueLamports: number | null, label: string) => {
    const job = reopenJob(pos.autoReopen, pos.id, reason, valueLamports);
    if (!job) return;
    await opens
      .add("open", job, { jobId: `open_${job.requestId}`, delay: REOPEN_DELAY_MS, attempts: 1, removeOnComplete: { age: 86_400 } })
      .then(() => notify(pos.userId, `🔁 ${label}: AUTO açık, aynı havuzda 1 dk sonra yeniden açılacak (${(Number(job.lamports) / 1e9).toFixed(4)} SOL, kalan ${job.autoReopen?.left ?? 0} tekrar).`))
      .catch((err) => log.warn({ position: pos.id, err: (err as Error).message }, "auto reopen enqueue failed"));
  };

  const worker = new Worker<ManagementJob>(
    QUEUES.MANAGEMENT,
    (job) => p.serial(() => handle(job)),
    { connection: p.connection, concurrency: 1 },
  );
  worker.on("failed", async (job, err) => {
    if (!job || job.attemptsMade < (job.opts.attempts ?? 1)) return;
    const [pos] = await db.select().from(schema.positions).where(eq(schema.positions.id, job.data.positionId));
    if (pos) await notify(pos.userId, `❌ Yönetim (${job.data.kind}) başarısız: ${err.message.slice(0, 150)}. Pozisyon ${pos.ourPosition?.slice(0, 8)}… elle kontrol edin.`);
  });

  async function handle(job: Job<ManagementJob>) {
    const j = job.data;
    const key = job.id!;
    const [row] = await db
      .select()
      .from(schema.positions)
      .leftJoin(schema.copySettings, eq(schema.copySettings.leaderId, schema.positions.leaderId))
      .leftJoin(schema.leaders, eq(schema.leaders.id, schema.positions.leaderId))
      .where(eq(schema.positions.id, j.positionId));
    if (!row) return { skipped: "missing" };
    const { positions: pos, copy_settings: copySet, leaders: leader } = row;
    if (j.reason === "leftover_cleanup") return closeLeftover(pos, leader?.label ?? "manuel");
    // Positions the user opened themselves follow manual_settings instead of a leader's copy settings.
    const manual = pos.leaderId ? null : (await db.select().from(schema.manualSettings).where(eq(schema.manualSettings.userId, pos.userId)))[0];
    if (!pos.leaderId && pos.origin !== "panel" && pos.origin !== "telegram" && manual && !manual.enabled) return { skipped: "manual_off" };
    const cs = copySet ?? manual ?? null;
    const label = leader?.label ?? "manuel";
    if (j.kind === "close_empty") return closeIfStillEmpty(pos, label);
    if (j.manual) return manualAction(pos, j, key, label);
    if (pos.protocol === "damm_v2" || pos.protocol === "dlmm_pro") return dammExit(pos, label, key, j);
    if (pos.state !== "ACTIVE" || !pos.ourPosition || pos.dryRun) return { skipped: `state_${pos.state}` };

    let [existing] = await db.select().from(schema.txs).where(and(eq(schema.txs.userId, pos.userId), eq(schema.txs.idempotencyKey, key)));
    if (existing?.status === "confirmed") return { done: true };
    if (!existing && j.kind === "rebalance") {
      // An auto-rebalance of this position that never finished: resume THAT one (its money is mid-way).
      const [open] = await db
        .select()
        .from(schema.txs)
        .where(and(eq(schema.txs.positionId, pos.id), eq(schema.txs.kind, "rebalance"), sql`${schema.txs.status} in ('planned', 'submitted')`, sql`${schema.txs.plan}->>'stage' in ('removed', 'opened')`));
      if (open) existing = open;
    }
    if (!existing && j.kind === "flip") {
      // A flip of this position that never finished (other job id, e.g. a later tick at another bin):
      // finish THAT one first, from its recorded signatures, instead of starting a second remove.
      const [open] = await db
        .select()
        .from(schema.txs)
        .where(and(eq(schema.txs.positionId, pos.id), eq(schema.txs.kind, "flip"), sql`${schema.txs.status} in ('planned', 'submitted')`, sql`${schema.txs.plan} ? 'remove'`));
      if (open) existing = open;
    }
    const progress: FlipProgress = (existing?.plan as unknown as FlipProgress) ?? { stage: "planned", signatures: [] };
    // A flip with a recorded step resumes from the chain, not from a new decision.
    const resumingFlip = j.kind === "flip" && (progress.stage !== "planned" || !!progress.remove);
    const arProgress = progress as unknown as ArProgress;
    const resumingAr = j.kind === "rebalance" && (arProgress.stage === "removed" || arProgress.stage === "opened");
    // The old account is already closed: nothing to read or decide, just finish the move.
    if (resumingAr && existing) return autoRebalance(pos, existing, arProgress, null, 0, label);

    // Re-check on chain unless we are resuming a flip whose token is already out.
    const exits: ExitRules = pos.exitRulesSaved ? exitRulesOf(pos) : exitRulesOf(cs);
    // Panel/Telegram opens and adopted own positions ("manual") carry their own settings (editable per position).
    const own = !pos.leaderId && (pos.origin === "panel" || pos.origin === "telegram" || pos.origin === "manual");
    const flip = flipParamsFrom(own ? (pos.managementParams ?? cs?.managementParams) : cs?.managementParams);
    const activity = await positionActivity(db, pos.id);
    const read = await readLivePosition(builder, pos, activity.lastActionAt);
    const { activeId, binStep, feeX, feeY, pnlKnown } = read;
    // The manager's exit memory (bounce low, time above range) with this read on top; not saved here.
    const now = Date.now();
    const state = { ...read.state, now, exit: advanceExitState(exitStateFrom(pos.exitState), { pnlBps: pnlBps(read.state).pnlBps, activeId, upperBinId: read.state.upperBinId, now }, exits) };
    // Unknown PnL basis (an old withdrawal was never measured) → no TP/SL; decide() itself refuses empty reads.
    const decideNow = () => decide(state, own ? pos.managementMode : (cs?.managementMode ?? pos.managementMode), pnlKnown ? exits : NO_EXITS, flip);
    const d = resumingFlip || resumingAr ? null : decideNow();
    if (j.kind === "compound") {
      // Exits and flips win over compounding; and fees must still be worth it.
      const c = shouldCompound({ feeX, feeY, activeId, binStep, lastCompoundAt: pos.lastCompoundAt, openedAt: pos.openedAt, intervalMinutes: own ? pos.compoundMinutes : (cs?.compoundIntervalMinutes ?? null), minLamports: BigInt(config.COMPOUND_MIN_LAMPORTS), widthBins: state.upperBinId - state.lowerBinId + 1, priorityMicroLamports: config.PRIORITY_FEE_MICROLAMPORTS });
      if (d?.do !== "hold" || c.do !== "compound") return { skipped: "stale" };
      return compound(pos, label, key, feeX, feeY, activeId);
    }
    if (d && d.do !== j.kind) {
      log.info({ position: pos.id, wanted: j.kind, now: d.do }, "management decision is stale, dropped");
      return { skipped: "stale" };
    }

    const [t] = existing
      ? [existing]
      : await db
          .insert(schema.txs)
          .values({ userId: pos.userId, positionId: pos.id, idempotencyKey: key, kind: j.kind as "close" | "flip" | "reshape" | "rebalance", status: "planned", reason: j.reason, dryRun: false, plan: progress as never })
          .onConflictDoNothing()
          .returning();
    if (!t) return { skipped: "race" };
    const save = (v: Partial<typeof schema.txs.$inferInsert>) => db.update(schema.txs).set(v).where(eq(schema.txs.id, t.id));
    const onSignature = async (sig: string) => {
      progress.signatures.push(sig);
      await save({ status: "submitted", signature: sig, plan: progress as never });
    };
    const sendAll = async (built: BuiltTxs) => {
      for (const [i, tx] of built.txs.entries()) await sender.send(tx, built.extraSigners.get(i) ?? [], opts(onSignature));
    };
    const info = await builder.poolInfo(pos.pool);
    const tokenMint = info.mintY === WSOL_MINT ? info.mintX : info.mintY;

    if (j.kind === "close") {
      // Never close in the middle of an unfinished flip: its token is in the wallet, not in the position,
      // so the position only LOOKS like it lost it. The flip finishes first; the exit is re-decided after.
      const [openFlip] = await db
        .select({ id: schema.txs.id })
        .from(schema.txs)
        // A flip record stuck for over 30 min (needs review) must not block exits forever.
        .where(and(eq(schema.txs.positionId, pos.id), eq(schema.txs.kind, "flip"), sql`${schema.txs.status} in ('planned', 'submitted')`, sql`${schema.txs.updatedAt} > now() - interval '30 minutes'`))
        .limit(1);
      if (openFlip && openFlip.id !== t.id) {
        await save({ status: "failed", reason: "flip_in_progress" });
        return { skipped: "flip_in_progress" };
      }
      const before = await builder.tokenBalance(tokenMint);
      await sendAll(await builder.remove({ pool: pos.pool, position: pos.ourPosition, bps: 10_000, close: true }));
      // A flip stuck for over 30 min still holds its token in the wallet: sell it with the close's own.
      const flipHeld = await abandonOpenFlips(db, pos.id).catch(() => 0n);
      const received = (await builder.tokenBalance(tokenMint)) - before + flipHeld;
      await save({ status: "confirmed" });
      // Final value = what the decision saw just before the close (the chain ledger refines it later).
      await db
        .update(schema.positions)
        .set({ state: "CLOSED", closedAt: new Date(), closeReason: j.reason, ...(d && d.do === "close" ? { currentValueSol: String(d.valueY / 1e9) } : {}) })
        .where(eq(schema.positions.id, pos.id));
      if (received > 0n) {
        await p.swapback.enqueue({ userId: pos.userId, key: t.id, leaderEventId: null, positionId: pos.id, mint: tokenMint, pool: pos.pool, amount: received.toString(), label });
      }
      const pnl = d && d.do === "close" ? ` (PnL %${(d.pnlBps / 100).toFixed(2)})` : "";
      await notify(pos.userId, `[CANLI] ${label}: ${closeReasonTr(j.reason)} ile kapatıldı${pnl}${received > 0n ? ", token SOL'e çevrilmek üzere kuyrukta" : ""}`);
      await maybeReopen(pos, j.reason, d && d.do === "close" ? d.valueY : null, label);
      return { closed: true };
    }

    // ── Precision Hybrid / RL: one rebalance_liquidity, same range, 50% spot + 50% bid-ask around the price ──
    if (j.kind === "reshape") {
      // Explicit bounds: without them the program only empties the active bin (seen in mainnet simulation).
      const removes = [{ minBinId: state.lowerBinId, maxBinId: state.upperBinId, bps: 10_000 }];
      const held = { x: BigInt(Math.floor(state.bins.reduce((s, b) => s + b.x, 0))), y: BigInt(Math.floor(state.bins.reduce((s, b) => s + b.y, 0))) };
      // Swapless: each side goes back on its own side, minus a hair so the deposit never exceeds what came out.
      const keep = (v: bigint) => (v * 995n) / 1000n;
      const adds = hybridAdds(state.lowerBinId, state.upperBinId, activeId, { x: keep(held.x), y: keep(held.y) }, binStep);
      const built = await builder.rebalanceOne({ pool: pos.pool, position: pos.ourPosition, removes, adds, favorX: false, claimFee: false, maxActiveBinSlippage: 5, slippagePct: 5 });
      const before = await builder.tokenBalance(tokenMint);
      await sendAll(built);
      const left = (await builder.tokenBalance(tokenMint)) - before;
      if (left > 0n) await p.swapback.enqueue({ userId: pos.userId, key: t.id, leaderEventId: null, positionId: pos.id, mint: tokenMint, pool: pos.pool, amount: left.toString(), label });
      await save({ status: "confirmed", plan: { signatures: progress.signatures, activeId, adds: adds.length } as never });
      const chain = await builder.positionBins(pos.pool, pos.ourPosition);
      await db.update(schema.positions).set({ lastFlipBinId: activeId, lowerBinId: chain.lower, upperBinId: chain.upper }).where(eq(schema.positions.id, pos.id));
      await notify(pos.userId, `[CANLI] ${label}: Precision Hybrid reshape yapıldı (fiyat ${d && d.do === "reshape" ? d.movedBins : "?"} bin kaydı), likidite yeni fiyatın etrafında %50 spot + %50 bid-ask.`);
      return { reshaped: true };
    }

    // ── Auto-rebalance (HawkFi swapless AR): everything out and closed, same width reopened on the other side of
    //    the CURRENT price, same SOL (up) or token (down), no swap. Each stage is saved before the next one. ──
    if (j.kind === "rebalance") {
      if (!d || d.do !== "rebalance") return { skipped: "stale" };
      return autoRebalance(pos, t, arProgress, d, state.bins.reduce((sum, b) => sum + b.y, 0), label, Number(feeY));
    }

    // ── flip: remove the token bins, then add exactly what came out above the price (see flipSteps.ts) ──
    const owner = builder.owner.toBase58();
    const r = await runFlip(progress, {
      save: async (pr) => {
        await save({ plan: pr as never, ...(pr.signatures.length ? { status: "submitted", signature: pr.signatures[pr.signatures.length - 1] } : {}) });
      },
      statuses: (sigs) => Promise.all(sigs.map((s) => sender.status(s).catch(() => "unknown" as const))),
      tokenDelta: async (sigs, side) => {
        let delta = 0n;
        for (const s of sigs) {
          const tx = await builder.connection.getTransaction(s, { commitment: "confirmed", maxSupportedTransactionVersion: 1 as 0 });
          if (!tx?.meta) throw new Error(`flip: transaction ${s} not readable yet`);
          const mint = side === "x" ? tokenMint : WSOL_MINT;
          const bal = (list: typeof tx.meta.postTokenBalances) =>
            (list ?? []).filter((b) => b.owner === owner && b.mint === mint).reduce((t, b) => t + BigInt(b.uiTokenAmount.amount), 0n);
          delta += bal(tx.meta.postTokenBalances) - bal(tx.meta.preTokenBalances);
          if (side === "y") {
            // SOL out of the position = our lamports change + the fee we paid (we are the fee payer, account 0).
            const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses });
            const i = keys.staticAccountKeys.findIndex((k) => k.toBase58() === owner);
            if (i >= 0) delta += BigInt(tx.meta.postBalances[i]! - tx.meta.preBalances[i]!) + (i === 0 ? BigInt(tx.meta.fee) : 0n);
          }
        }
        return delta;
      },
      decide: async () => {
        const now = d ?? decideNow();
        return now.do === "flip" ? { ...now.withdraw, side: now.side, ask: { from: now.ask.from, to: now.ask.to } } : null;
      },
      buildRemove: (w) => builder.removeRange({ pool: pos.pool, position: pos.ourPosition!, fromBinId: w.from, toBinId: w.to, bps: 10_000 }),
      buildAdd: async (amount, w) => {
        const px = (await builder.poolInfo(pos.pool)).activeBinId;
        if (w?.side === "y") {
          // Back flip: the SOL goes back below the CURRENT price into the bins it came from, bid-ask shaped
          // (more SOL far from the price), like the position before the flip.
          const width = (w.ask?.to ?? w.to) - (w.ask?.from ?? w.from) + 1;
          let lo = w.ask?.from ?? w.from;
          let hi = Math.min(w.ask?.to ?? w.to, px - 1);
          if (hi < lo) [lo, hi] = [px - width, px - 1];
          return builder.add({ pool: pos.pool, position: pos.ourPosition!, lowerBinId: lo, upperBinId: hi, amountSol: amount, strategy: "bid_ask", slippagePct: 1 });
        }
        // Down flip: the decided ask (sell style), moved up if the price has risen into it since; always above the
        // CURRENT price. Older progress rows without an ask: as before, right above the price, as wide as withdrawn.
        const n = flip.askBins ?? Math.max(10, w ? w.to - w.from + 1 : 10);
        const ask = w?.ask ? askAbove(w.ask, px) : { from: px + 1, to: px + n };
        return builder.addToken({ pool: pos.pool, position: pos.ourPosition!, fromBinId: ask.from, toBinId: ask.to, amount, strategy: flip.askShape, slippagePct: 1 });
      },
      send: (tx, extra, onSig) => sender.send(tx as never, extra as never, opts(onSig)).then(() => undefined),
      now: () => Date.now(),
    });
    if ("skipped" in r) {
      await save({ status: "skipped", reason: "stale" });
      return r;
    }
    if ("waiting" in r) throw new Error(`flip ${r.waiting} adımı hâlâ zincirde bekliyor; yeni işlem üretilmedi, tekrar bakılacak`);
    if ("review" in r) {
      await save({ status: "failed", reason: "partial_needs_review" });
      await notify(pos.userId, `⚠️ ${label}: ${r.review}. Yeni işlem gönderilmedi; pozisyonu Solscan'den kontrol edin. İmzalar: ${progress.signatures.join(", ")}`);
      return r;
    }
    await save({ status: "confirmed", plan: progress as never });
    const chain = await builder.positionBins(pos.pool, pos.ourPosition);
    const nowActive = (await builder.poolInfo(pos.pool)).activeBinId;
    await db
      .update(schema.positions)
      .set({ lastFlipBinId: nowActive, lowerBinId: chain.lower, upperBinId: chain.upper })
      .where(eq(schema.positions.id, pos.id));
    const back = progress.withdraw?.side === "y";
    await notify(
      pos.userId,
      back
        ? `[CANLI] ${label}: geri flip yapıldı (${progress.signatures.length} işlem); fiyat flip öncesi seviyeye döndü, SOL fiyatın altına ilk şekliyle (Bid-Ask) geri kondu.`
        : `[CANLI] ${label}: ${j.reason.replace("_", " ")} yapıldı (${progress.signatures.length} işlem); token fiyatın üstüne kondu.`,
    );
    return { flipped: true };
  }

  /** Auto-rebalance (see ArProgress). `d` is null when resuming a stopped one. */
  async function autoRebalance(
    pos: typeof schema.positions.$inferSelect,
    t: typeof schema.txs.$inferSelect,
    ar: ArProgress,
    d: { direction: "up" | "down"; from: number; to: number; shape: "spot" | "curve" | "bid_ask" } | null,
    heldY: number,
    label: string,
    feeYOut = 0,
  ) {
    const save = (v: Partial<typeof schema.txs.$inferInsert>) => db.update(schema.txs).set(v).where(eq(schema.txs.id, t.id));
    const info = await builder.poolInfo(pos.pool);
    const tokenMint = info.mintY === WSOL_MINT ? info.mintX : info.mintY;
    const saveAr = (status?: "submitted" | "confirmed" | "failed", reason?: string) =>
      save({ plan: ar as never, ...(status ? { status } : {}), ...(reason ? { reason } : {}), ...(ar.signatures.length ? { signature: ar.signatures[ar.signatures.length - 1] } : {}) });
    const sendSteps = async (built: BuiltTxs) => {
      for (const [i, tx] of built.txs.entries()) {
        try {
          await sender.send(tx, built.extraSigners.get(i) ?? [], opts(async (sig) => {
            ar.signatures.push(sig);
            await saveAr("submitted");
          }));
        } catch (err) {
          throw new StepError(i, err);
        }
      }
      return null;
    };
    if (ar.stage === "planned") {
      if (ar.signatures?.length) {
        // Stopped in the middle of the withdrawal: what landed is not known here. Never send again blindly.
        await saveAr("failed", "partial_needs_review");
        await notify(pos.userId, `⚠️ ${label}: Auto-rebalance çekim aşamasında yarıda kaldı. Yeni işlem gönderilmedi; pozisyonu kontrol edin. İmzalar: ${ar.signatures.join(", ")}`);
        return { review: true };
      }
      if (!d) return { skipped: "stale" };
      ar.signatures = [];
      ar.direction = d.direction;
      ar.width = d.to - d.from + 1;
      ar.shape = d.shape;
      ar.oldPosition = pos.ourPosition!;
      const before = await builder.tokenBalance(tokenMint);
      await saveAr();
      await sendSteps(await builder.remove({ pool: pos.pool, position: pos.ourPosition!, bps: 10_000, close: true }));
      const tokenIn = (await builder.tokenBalance(tokenMint)) - before;
      ar.solOut = String(Math.max(0, Math.floor(heldY + feeYOut)));
      ar.tokenOut = String(tokenIn > 0n ? tokenIn : 0n);
      if (d.direction === "up") {
        // SOL back in = what the bins held, minus a hair (never more than came out). Token fees claimed with the
        // close are sold like any leftover.
        ar.amount = String(BigInt(Math.floor(heldY * 0.995)));
        if (tokenIn > 0n) await p.swapback.enqueue({ userId: pos.userId, key: `${t.id}_fees`, leaderEventId: null, positionId: pos.id, mint: tokenMint, pool: pos.pool, amount: tokenIn.toString(), label });
      } else {
        ar.amount = String(tokenIn > 0n ? tokenIn : 0n);
      }
      ar.stage = "removed";
      await saveAr();
      // Keep reading the old account's history in the chain ledger after the address changes.
      await db
        .update(schema.positions)
        .set({ ledger: sql`jsonb_set(coalesce(${schema.positions.ledger}, '{"in":0,"out":0,"fee":0,"sigs":{},"at":0}'::jsonb), ${`{sigs,${pos.ourPosition}}`}::text[], coalesce(${schema.positions.ledger}->'sigs'->${pos.ourPosition}, 'null'::jsonb))` })
        .where(eq(schema.positions.id, pos.id));
    }
    const px = (await builder.poolInfo(pos.pool)).activeBinId;
    const width = ar.width ?? 69;
    if (ar.stage === "removed") {
      // Range from the price NOW (it may have moved since the decision).
      ar.from = ar.direction === "up" ? px - width : px + 1;
      ar.to = ar.direction === "up" ? px - 1 : px + width;
      const built = await builder.open({ pool: pos.pool, lowerBinId: ar.from, upperBinId: ar.to, amountSol: 0n, strategy: null, slippagePct: DEPOSIT_SLIPPAGE_PCT });
      ar.newPosition = built.position!;
      await saveAr(); // the new address is known before anything is sent
      const exists = await builder.connection.getAccountInfo(new PublicKey(ar.newPosition), "confirmed").catch(() => null);
      if (!exists) await sendSteps(built);
      ar.stage = "opened";
      await saveAr();
      await db
        .update(schema.positions)
        .set({ ourPosition: ar.newPosition, lowerBinId: ar.from, upperBinId: ar.to, entryActiveBinId: px, lastFlipBinId: null, exitState: null })
        .where(eq(schema.positions.id, pos.id));
    }
    // stage "opened": deposit (skipped if the new position already holds liquidity, i.e. it landed before a restart).
    const newPos = ar.newPosition!;
    if (pos.ourPosition !== newPos) {
      // Stopped between saving "opened" and moving the row: move it now (range from the plan).
      await db
        .update(schema.positions)
        .set({ ourPosition: newPos, lowerBinId: ar.from!, upperBinId: ar.to!, entryActiveBinId: px, lastFlipBinId: null, exitState: null })
        .where(eq(schema.positions.id, pos.id));
    }
    const chainNow = await builder.positionBins(pos.pool, newPos).catch(() => null);
    const funded = !!chainNow?.bins.some((b) => b.x > 0 || b.y > 0);
    const amount = BigInt(ar.amount ?? "0");
    let leftover = 0n;
    if (!funded && amount > 0n) {
      const retryLog = (attempt: number) => log.info({ position: pos.id, attempt }, "auto-rebalance deposit: price moved, rebuilding");
      if (ar.direction === "up") {
        await sendRebuilding(() => builder.add({ pool: pos.pool, position: newPos, lowerBinId: ar.from!, upperBinId: ar.to!, amountSol: amount, strategy: ar.shape ?? "bid_ask", slippagePct: DEPOSIT_SLIPPAGE_PCT }), sendSteps, retryLog);
      } else {
        const live = (await builder.poolInfo(pos.pool)).activeBinId;
        const from = Math.max(ar.from!, live + 1);
        if (from > ar.to!) leftover = amount; // the price ran through the whole new range: sell instead
        else await sendRebuilding(() => builder.addToken({ pool: pos.pool, position: newPos, fromBinId: from, toBinId: ar.to!, amount, strategy: ar.shape ?? "bid_ask", slippagePct: DEPOSIT_SLIPPAGE_PCT }), sendSteps, retryLog);
      }
    }
    if (leftover > 0n) await p.swapback.enqueue({ userId: pos.userId, key: `${t.id}_left`, leaderEventId: null, positionId: pos.id, mint: tokenMint, pool: pos.pool, amount: leftover.toString(), label });
    await saveAr("confirmed");
    const chain = await builder.positionBins(pos.pool, newPos).catch(() => null);
    if (chain) await db.update(schema.positions).set({ lowerBinId: chain.lower, upperBinId: chain.upper }).where(eq(schema.positions.id, pos.id));
    // What came out and did not go back in (the 0.5% SOL margin, claimed fees, sold token) left the position:
    // count it as taken out, or the PnL (and TP/SL) would see it as a loss. Unknown (old plan) → PnL unknown.
    const pxNow = Math.pow(1 + (await builder.poolInfo(pos.pool)).binStep / 10_000, px);
    const outLamports =
      ar.solOut === undefined || ar.tokenOut === undefined
        ? null
        : Math.max(0, Number(ar.solOut) - (ar.direction === "up" ? Number(amount) : 0)) +
          Math.max(0, Number(ar.tokenOut) - (ar.direction === "down" && leftover === 0n ? Number(amount) : 0)) * pxNow;
    await db
      .update(schema.positions)
      .set({ withdrawnSol: outLamports === null ? null : sql`${schema.positions.withdrawnSol} + ${String(outLamports / 1e9)}::numeric` })
      .where(eq(schema.positions.id, pos.id));
    const what = ar.direction === "up" ? `${(Number(amount) / 1e9).toFixed(4)} SOL fiyatın altına` : "token fiyatın üstüne";
    await notify(pos.userId, `[CANLI] ${label}: Auto-rebalance ${ar.direction === "up" ? "yukarı" : "aşağı"} yapıldı (${ar.signatures.length} işlem); aralık ${ar.from}..${ar.to} bin'lerine taşındı, ${what} kondu (${ar.shape}, swap yok).${leftover > 0n ? " Fiyat yeni aralığı da geçtiği için token SOL'e çevrilmek üzere kuyrukta." : ""}`);
    return { rebalanced: true };
  }

  /**
   * position:close-leftover: a position recorded CLOSED whose account is still on chain (an emptied position
   * whose close_position_if_empty did nothing because fees were unclaimed). Claim + close, then verify it is gone.
   */
  async function closeLeftover(pos: typeof schema.positions.$inferSelect, label: string) {
    const [t] = await db
      .select()
      .from(schema.txs)
      .where(and(eq(schema.txs.positionId, pos.id), eq(schema.txs.reason, "leftover_cleanup"), eq(schema.txs.status, "planned")));
    if (!t) return { skipped: "no_request" };
    const save = (v: Partial<typeof schema.txs.$inferInsert>) => db.update(schema.txs).set(v).where(eq(schema.txs.id, t.id));
    if (pos.state !== "CLOSED" || pos.dryRun || pos.protocol !== "dlmm" || !pos.ourPosition) {
      await save({ status: "skipped", error: `not a closed live DLMM position (${pos.state})` });
      return { skipped: "not_applicable" };
    }
    const account = new PublicKey(pos.ourPosition);
    const before = await builder.connection.getAccountInfo(account, "confirmed");
    if (!before) {
      await save({ status: "skipped", error: "account already closed" });
      await notify(pos.userId, `${label}: ${pos.ourPosition} zaten kapalı, işlem gerekmedi.`);
      return { skipped: "already_closed" };
    }
    const info = await builder.poolInfo(pos.pool);
    const tokenMint = info.mintY === WSOL_MINT ? info.mintX : info.mintY;
    const solBefore = await builder.connection.getBalance(builder.owner, "confirmed");
    const tokenBefore = await builder.tokenBalance(tokenMint);
    const sigs: string[] = [];
    const built = await builder.remove({ pool: pos.pool, position: pos.ourPosition, bps: 10_000, close: true });
    for (const [i, tx] of built.txs.entries()) {
      await sender.send(tx, built.extraSigners.get(i) ?? [], opts(async (sig) => {
        sigs.push(sig);
        await save({ status: "submitted", signature: sig, plan: { signatures: sigs } as never });
      }));
    }
    const after = await builder.connection.getAccountInfo(account, "confirmed");
    const solGain = (await builder.connection.getBalance(builder.owner, "confirmed")) - solBefore;
    const tokenIn = (await builder.tokenBalance(tokenMint)) - tokenBefore;
    if (after) {
      await save({ status: "failed", error: "account still open after claim + close" });
      await notify(pos.userId, `⚠️ ${label}: ${pos.ourPosition} için claim + kapatma gönderildi (${sigs.join(", ")}) ama hesap hâlâ açık. Elle kontrol edin.`);
      return { failed: true };
    }
    await save({ status: "confirmed", solDelta: BigInt(solGain), plan: { signatures: sigs } as never });
    if (tokenIn > 0n) await p.swapback.enqueue({ userId: pos.userId, key: t.id, leaderEventId: null, positionId: pos.id, mint: tokenMint, pool: pos.pool, amount: tokenIn.toString(), label });
    // The chain ledger re-reads this position (its claim now counts in the portfolio numbers).
    await db.update(schema.positions).set({ ledger: null }).where(eq(schema.positions.id, pos.id));
    await notify(pos.userId, `[CANLI] ${label}: kapanmamış pozisyon ${pos.ourPosition} kapatıldı (claim + close, ${sigs.length} işlem). Cüzdana ${(solGain / 1e9).toFixed(4)} SOL döndü${tokenIn > 0n ? ", token fee'leri SOL'e çevrilmek üzere kuyrukta" : ""}.`);
    return { closedLeftover: true };
  }

  /** LP Agent: an empty copy whose funding never came is closed after ~1 minute; the rent comes back. */
  async function closeIfStillEmpty(pos: typeof schema.positions.$inferSelect, label: string) {
    if (pos.state !== "OPENING" || pos.dryRun || pos.depositedSol > 0n || pos.fundedAt) return { skipped: "funded_or_gone" };
    if (!pos.ourPosition) {
      // DAMM V2 empty opens never touched the chain: just close the record.
      await db.update(schema.positions).set({ state: "CLOSED", closedAt: new Date(), closeReason: "unfunded_empty" }).where(eq(schema.positions.id, pos.id));
      return { closedEmpty: true };
    }
    let built: BuiltTxs;
    if (pos.protocol === "dlmm_pro") {
      // An open whose funding add failed: the NFT position exists but holds nothing.
      const r = await p.pro.slots(pos.ourPosition);
      if (r.status === "error") throw new Error(r.message);
      if (r.status === "ok" && r.slots.some((x) => x.liquidity > 0n)) return markFunded(pos, label);
      if (r.status === "missing") {
        await db.update(schema.positions).set({ state: "CLOSED", closedAt: new Date(), closeReason: "unfunded_empty" }).where(eq(schema.positions.id, pos.id));
        return { closedEmpty: true };
      }
      built = await p.pro.close({ pool: pos.pool, position: pos.ourPosition });
    } else {
      const chain = await builder.positionBins(pos.pool, pos.ourPosition);
      if (chain.bins.some((b) => b.x > 0 || b.y > 0)) return markFunded(pos, label);
      built = await builder.remove({ pool: pos.pool, position: pos.ourPosition, bps: 10_000, close: true });
    }
    for (const [i, tx] of built.txs.entries()) await sender.send(tx, built.extraSigners.get(i) ?? [], { priorityMicroLamports: config.PRIORITY_FEE_MICROLAMPORTS });
    await db.update(schema.positions).set({ state: "CLOSED", closedAt: new Date(), closeReason: "unfunded_empty" }).where(eq(schema.positions.id, pos.id));
    await notify(pos.userId, `[CANLI] ${label}: fonlama gelmedi, boş kopya kapatıldı ve rent geri alındı.`);
    return { closedEmpty: true };
  }

  /**
   * A copy recorded as unfunded (its open failed half-way) that does hold liquidity: part of the deposit
   * landed. Manage it from its measured value; PnL is counted from here (what went in exactly is not known).
   */
  async function markFunded(pos: typeof schema.positions.$inferSelect, label: string) {
    if (pos.fundedAt || pos.depositedSol > 0n) return { skipped: "funded" };
    const a = alt(pos.protocol);
    let value: number;
    if (a) value = await a.positionValue(pos.pool, pos.ourPosition!);
    else {
      const [info, pb] = await Promise.all([builder.poolInfo(pos.pool), builder.positionBins(pos.pool, pos.ourPosition!)]);
      const px = (id: number) => Math.pow(1 + info.binStep / 10_000, id);
      value = pb.bins.reduce((v, b) => v + (info.solIsY ? b.y + b.x * px(b.id) : b.x + b.y / px(b.id)), 0);
    }
    if (!(Number(value) > 0)) return { skipped: "funded_unreadable" };
    await db.update(schema.positions).set({ state: "ACTIVE", fundedAt: new Date(), depositedSol: BigInt(Math.round(Number(value))) }).where(eq(schema.positions.id, pos.id));
    await notify(pos.userId, `[CANLI] ${label}: yarım kalan açılışın bir kısmı pozisyona girmiş (${(Number(value) / 1e9).toFixed(4)} SOL). Pozisyon bu değerden yönetime alındı.`);
    return { markedFunded: true };
  }

  /** DAMM V2 copies: TP/SL/trailing exits (no flips — those are a DLMM bin strategy). Re-checked on chain. */
  async function dammExit(pos: typeof schema.positions.$inferSelect, label: string, key: string, j: ManagementJob) {
    if (j.kind !== "close" || pos.state !== "ACTIVE" || !pos.ourPosition) return { skipped: "not_applicable" };
    const a = alt(pos.protocol)!;
    const value = await a.positionValue(pos.pool, pos.ourPosition);
    if (!(value > 0) || pos.withdrawnSol === null) return { skipped: "unreliable_read" };
    const exits: ExitRules = pos.exitRulesSaved ? exitRulesOf(pos) : NO_EXITS;
    const base = { bins: [{ id: 0, x: 0, y: value }], activeId: 0, binStep: 1, depositedY: Number(pos.depositedSol), claimedFeesY: feesTakenOutLamports(pos), peakY: pos.peakValue ? Number(pos.peakValue) * 1e9 : value, entryActiveId: 0, lastFlipActiveId: null, lowerBinId: 0, upperBinId: 0 };
    const now = Date.now();
    const exit = advanceExitState(exitStateFrom(pos.exitState), { pnlBps: pnlBps(base).pnlBps, activeId: 0, upperBinId: 0, now }, exits);
    const d = decide({ ...base, exit, now }, "mirror", exits);
    if (d.do !== "close") return { skipped: "stale" };
    const [t] = await db.insert(schema.txs).values({ userId: pos.userId, positionId: pos.id, idempotencyKey: key, kind: "close", status: "planned", reason: d.reason, dryRun: false }).onConflictDoNothing().returning();
    if (!t) return { skipped: "duplicate" };
    const mint = await a.tokenMint(pos.pool);
    const before = await builder.tokenBalance(mint);
    const built = await a.remove(pos.pool, pos.ourPosition, 10_000, true);
    for (const [i, tx] of built.txs.entries()) await sender.send(tx, built.extraSigners.get(i) ?? [], opts(async (sig) => void (await db.update(schema.txs).set({ status: "submitted", signature: sig }).where(eq(schema.txs.id, t.id)))));
    const received = (await builder.tokenBalance(mint)) - before;
    await db.update(schema.txs).set({ status: "confirmed" }).where(eq(schema.txs.id, t.id));
    await db.update(schema.positions).set({ state: "CLOSED", closedAt: new Date(), closeReason: d.reason, currentValueSol: String(value / 1e9) }).where(eq(schema.positions.id, pos.id));
    if (received > 0n) await p.swapback.enqueue({ userId: pos.userId, key: t.id, leaderEventId: null, positionId: pos.id, mint, pool: pos.pool, amount: received.toString(), label });
    await notify(pos.userId, `[CANLI] ${label}: ${a.name} kopya ${closeReasonTr(d.reason)} ile kapatıldı (PnL %${(d.pnlBps / 100).toFixed(2)})`);
    return { closed: true };
  }

  /** Claim fees, add SOL fees back below price and token fees above it (or sell them). */
  async function compound(pos: typeof schema.positions.$inferSelect, label: string, key: string, feeX: bigint, feeY: bigint, activeId: number, reason = "auto_compound") {
    const [t] = await db
      .insert(schema.txs)
      .values({ userId: pos.userId, positionId: pos.id, idempotencyKey: key, kind: "compound", status: "planned", reason, dryRun: false })
      .onConflictDoNothing()
      .returning();
    if (!t) return { skipped: "duplicate" };
    const sigs: string[] = [];
    const onSignature = async (sig: string) => {
      sigs.push(sig);
      await db.update(schema.txs).set({ status: "submitted", signature: sig }).where(eq(schema.txs.id, t.id));
    };
    const sendAll = async (built: BuiltTxs) => {
      for (const [i, tx] of built.txs.entries()) await sender.send(tx, built.extraSigners.get(i) ?? [], opts(onSignature));
    };
    // Deposits: wider bin tolerance and rebuilt at the new price if the first tx failed on price movement
    // (the claim already landed; a failed add would leave the fees in the wallet, unrecorded).
    const sendSteps = async (built: BuiltTxs) => {
      for (const [i, tx] of built.txs.entries()) {
        try {
          await sender.send(tx, built.extraSigners.get(i) ?? [], opts(onSignature));
        } catch (err) {
          throw new StepError(i, err);
        }
      }
      return null;
    };
    const retryLog = (attempt: number) => log.info({ position: pos.id, attempt }, "compound deposit: price moved, rebuilding");
    const pool = pos.pool;
    const position = pos.ourPosition!;
    await sendAll(await builder.claim({ pool, position }));
    const chain = await builder.positionBins(pool, position);
    const ranges = compoundRanges(chain.lower, chain.upper, activeId);
    const shape = "spot" as const; // HawkFi default: compounded fees spread evenly over the range
    const lines: string[] = [];
    const info = await builder.poolInfo(pool);
    const tokenMint = info.mintY === WSOL_MINT ? info.mintX : info.mintY;
    const feesValue = Number(feeY) + Number(feeX) * Math.pow(1 + info.binStep / 10_000, activeId);
    let solIn = false;
    let tokenIn = false;
    let failure: Error | null = null;
    try {
      if (feeY > 0n && ranges.sol) {
        const sol = ranges.sol;
        await sendRebuilding(() => builder.add({ pool, position, lowerBinId: sol.from, upperBinId: sol.to, amountSol: feeY, strategy: shape, slippagePct: DEPOSIT_SLIPPAGE_PCT }), sendSteps, retryLog);
        solIn = true;
        lines.push(`${(Number(feeY) / 1e9).toFixed(4)} SOL`);
      }
      if (feeX > 0n && ranges.token) {
        const tok = ranges.token;
        await sendRebuilding(() => builder.addToken({ pool, position, fromBinId: tok.from, toBinId: tok.to, amount: feeX, strategy: shape, slippagePct: DEPOSIT_SLIPPAGE_PCT }), sendSteps, retryLog);
        tokenIn = true;
        lines.push("token fee'leri fiyatın üstüne");
      }
    } catch (err) {
      // The claim landed; the fees are in the wallet now. Record them as claimed (they count as profit) and
      // sell the token part, instead of losing them from the books.
      failure = err as Error;
    }
    if (feeX > 0n && !tokenIn) {
      await p.swapback.enqueue({ userId: pos.userId, key: t.id, leaderEventId: null, positionId: pos.id, mint: tokenMint, pool, amount: feeX.toString(), label });
      lines.push("token fee'leri SOL'e çevrilmek üzere kuyrukta");
    }
    await db
      .update(schema.txs)
      .set({ status: failure ? "failed" : "confirmed", ...(failure ? { reason: "compound_add_failed", error: failure.message.slice(0, 500) } : {}), solDelta: solIn ? -feeY : 0n, plan: { signatures: sigs, feeX: feeX.toString(), feeY: feeY.toString(), solIn, tokenIn } as never })
      .where(eq(schema.txs.id, t.id));
    // Compounded fees are profit, not new capital: depositedSol stays, so PnL shows them as gain.
    await addClaimed(pos.id, feesValue);
    // Token fees sold to SOL leave the position; only what went back in counts as compounded.
    const compounded = (solIn ? Number(feeY) : 0) + (tokenIn ? feesValue - Number(feeY) : 0);
    await db
      .update(schema.positions)
      .set({ lastCompoundAt: new Date(), compoundedFeeSol: sql`${schema.positions.compoundedFeeSol} + ${String(compounded / 1e9)}::numeric` })
      .where(eq(schema.positions.id, pos.id));
    if (failure) {
      await notify(pos.userId, `⚠️ ${label}: auto-compound'da fee'ler claim edildi ama pozisyona geri eklenemedi (${failure.message.slice(0, 120)}). SOL fee'leri cüzdanda, token fee'leri satış kuyruğunda; kârda sayılıyor.`);
      return { compounded: false, claimedOnly: true };
    }
    await notify(pos.userId, `[CANLI] ${label}: auto-compound (${lines.join(", ") || "sadece claim"}), ${sigs.length} işlem`);
    return { compounded: true };
  }

  async function addClaimed(positionId: string, lamports: number) {
    if (lamports <= 0) return;
    await db
      .update(schema.positions)
      .set({ claimedFeeSol: sql`${schema.positions.claimedFeeSol} + ${String(lamports / 1e9)}::numeric`, unclaimedFeeSol: "0" })
      .where(eq(schema.positions.id, positionId));
  }

  /**
   * Actions the user asked for in the panel (LP Agent "Manage Positions"):
   * zap out (close), decrease by %, claim fees (optionally sold to SOL), compound.
   * They run as asked: only the position state is checked, the engine is not consulted.
   */
  async function manualAction(pos: typeof schema.positions.$inferSelect, j: ManagementJob, key: string, label: string) {
    if (pos.state !== "ACTIVE") return { skipped: `state_${pos.state}` };
    const bps = j.kind === "close" ? 10_000 : Math.min(10_000, Math.max(1, j.bps ?? 10_000));
    const kind = j.kind === "decrease" ? "remove" : j.kind === "claim" ? "claim" : j.kind === "compound" ? "compound" : "close";
    const what = j.kind === "close" ? "kapatma (SOL'e)" : j.kind === "decrease" ? `%${bps / 100} azaltma` : j.kind === "claim" ? `fee claim${j.swapToSol ? " (SOL'e)" : ""}` : "compound";

    if (pos.dryRun) {
      const [t] = await db
        .insert(schema.txs)
        .values({ userId: pos.userId, positionId: pos.id, idempotencyKey: key, kind, status: "planned", reason: "manual", dryRun: true, plan: { bps, swapToSol: j.swapToSol ?? false } as never })
        .onConflictDoNothing()
        .returning();
      if (!t) return { skipped: "duplicate" };
      const value = pos.currentValueSol === null ? null : Number(pos.currentValueSol);
      if (j.kind === "close") {
        await db.update(schema.positions).set({ state: "CLOSED", closedAt: new Date(), closeReason: "manual" }).where(eq(schema.positions.id, pos.id));
      } else if (j.kind === "decrease") {
        // Scale the virtual position and its cost basis alike: the PnL % stays, the size shrinks.
        const keep = 1 - bps / 10_000;
        const sim = pos.simState as { bins?: Array<{ id: number; x: number; y: number }>; depositedY?: number } | null;
        await db
          .update(schema.positions)
          .set({
            depositedSol: BigInt(Math.round(Number(pos.depositedSol) * keep)),
            currentValueSol: value === null ? null : String(value * keep),
            simState: sim ? ({ ...sim, depositedY: (sim.depositedY ?? 0) * keep, bins: (sim.bins ?? []).map((b) => ({ ...b, x: b.x * keep, y: b.y * keep })) } as never) : null,
          })
          .where(eq(schema.positions.id, pos.id));
      }
      await notify(pos.userId, `[DENEME] ${label}: panelden ${what} istendi → yapardım.`);
      return { planned: true };
    }
    if (!pos.ourPosition) return { skipped: "no_position" };

    const [t] = await db
      .insert(schema.txs)
      .values({ userId: pos.userId, positionId: pos.id, idempotencyKey: key, kind, status: "planned", reason: "manual", dryRun: false, plan: { bps, swapToSol: j.swapToSol ?? false } as never })
      .onConflictDoNothing()
      .returning();
    if (!t) return { skipped: "duplicate" };
    const save = (v: Partial<typeof schema.txs.$inferInsert>) => db.update(schema.txs).set(v).where(eq(schema.txs.id, t.id));
    const sigs: string[] = [];
    const onSignature = async (sig: string) => {
      sigs.push(sig);
      await save({ status: "submitted", signature: sig });
    };
    const sendAll = async (built: BuiltTxs) => {
      for (const [i, tx] of built.txs.entries()) await sender.send(tx, built.extraSigners.get(i) ?? [], opts(onSignature));
    };

    const other = alt(pos.protocol);
    const damm = other !== null;
    let tokenMint: string;
    if (other) {
      tokenMint = await other.tokenMint(pos.pool);
    } else {
      const info = await builder.poolInfo(pos.pool);
      tokenMint = info.mintY === WSOL_MINT ? info.mintX : info.mintY;
    }

    if (j.kind === "compound") {
      if (damm) return { skipped: "compound_dlmm_only" };
      await db.delete(schema.txs).where(eq(schema.txs.id, t.id)); // compound() writes its own row
      const { activeId, feeX, feeY } = await readLivePosition(builder, pos);
      return compound(pos, label, key, feeX, feeY, activeId, "manual");
    }

    const before = await builder.tokenBalance(tokenMint);
    if (j.kind === "claim") {
      const unclaimed = pos.unclaimedFeeSol === null ? 0 : Number(pos.unclaimedFeeSol) * 1e9;
      await sendAll(other ? await other.claim(pos.pool, pos.ourPosition) : await builder.claim({ pool: pos.pool, position: pos.ourPosition }));
      await addClaimed(pos.id, unclaimed);
      if (j.reason === "auto_claim_sell") await db.update(schema.positions).set({ lastCompoundAt: new Date() }).where(eq(schema.positions.id, pos.id));
    } else {
      const close = bps === 10_000;
      const built = other
        ? await other.remove(pos.pool, pos.ourPosition, bps, close)
        : await builder.remove({ pool: pos.pool, position: pos.ourPosition, bps, close });
      await sendAll(built);
      if (close) {
        await db.update(schema.positions).set({ state: "CLOSED", closedAt: new Date(), closeReason: "manual" }).where(eq(schema.positions.id, pos.id));
      } else {
        // What was taken out leaves the cost basis too, so the remaining PnL % stays meaningful.
        await db
          .update(schema.positions)
          .set({ depositedSol: BigInt(Math.round(Number(pos.depositedSol) * (1 - bps / 10_000))) })
          .where(eq(schema.positions.id, pos.id));
      }
    }
    const received = (await builder.tokenBalance(tokenMint)) - before;
    await save({ status: "confirmed", plan: { bps, swapToSol: j.swapToSol ?? false, signatures: sigs } as never });
    const sell = j.kind !== "claim" || j.swapToSol;
    if (received > 0n && sell) {
      await p.swapback.enqueue({ userId: pos.userId, key: t.id, leaderEventId: null, positionId: pos.id, mint: tokenMint, pool: pos.pool, amount: received.toString(), label });
    }
    await notify(pos.userId, `[CANLI] ${label}: panelden ${what} yapıldı (${sigs.length} işlem)${received > 0n && sell ? ", token SOL'e çevrilmek üzere kuyrukta" : ""}.`);
    return { done: true };
  }

  return { close: async () => { await worker.close(); await opens.close(); } };
}
