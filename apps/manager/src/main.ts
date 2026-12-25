import { Queue } from "bullmq";
import { SmartLpIndexer } from "./smartLp.js";
import { syncLedgers } from "./ledgerSync.js";
import { AdoptionGate, creationSignature } from "./adopt.js";
import { sellStrandedTokens } from "./strandedTokens.js";
import { Redis } from "ioredis";
import { and, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { PublicKey } from "@solana/web3.js";
import {
  DlmmTxBuilder,
  SolanaRpc,
  QUEUES,
  applyFlip,
  applyMove,
  createConnection,
  decide,
  distribute,
  flipParamsFrom,
  feesTakenOutLamports,
  mergeBins,
  runService,
  type Bin,
  type Decision,
  type Logger,
  type ManagedPosition,
  type ManagementJob,
  type ExitRules,
  type FlipParams,
  type ManagementMode,
  readLivePosition,
  closedPnlLamports,
  NO_EXITS,
  REOPEN_DELAY_MS,
  reopenJob,
  type OpenJob,
  closeReasonTr,
  advanceExitState,
  exitRulesOf,
  exitStateFrom,
  pnlBps,
  shouldCompound,
  COMPOUND_MIN_GAP_MS,
  DammTxBuilder,
  DlmmProTxBuilder,
  evaluateFundProtection,
  valueInY,
  type NotificationJob,
  type SwapBackJob,
  type PoolInfo,
  type Shape,
  hybridBins,
  totalX,
  totalY,
} from "@binflip/core";
import { createDb, positionActivity, schema, type Db } from "@binflip/db";

const TICK_MS = Number(process.env.MANAGER_TICK_MS ?? 30_000);
/**
 * Adaptive cadence (Met Flipper: 20 s active / 60 s quiet): when an active bin of a managed pool moved since the
 * last tick, the next tick comes after MANAGER_FAST_TICK_MS instead, so exits and flips follow a moving price.
 */
const FAST_TICK_MS = Math.min(TICK_MS, Number(process.env.MANAGER_FAST_TICK_MS ?? 15_000));
const TICK_WATCHDOG_MS = Number(process.env.MANAGER_TICK_WATCHDOG_MS ?? 300_000);
/** AUTO reopen requests (dry-run closes happen here; live closes in the executor). */
let opens: Queue<OpenJob>;
/** Active bin per pool on the last tick. */
const lastActive = new Map<string, number>();
/** After an open or any transaction on a position, reads are not trusted for exits/flips for this long. */
const SETTLE_MS = Number(process.env.MANAGER_SETTLE_MS ?? 90_000);
/** Exit reason seen on the last read, per position (exits need two consecutive reads). */
const exitSeen = new Map<string, string>();
/** Priority fee the executor pays (compound cost estimate). */
const PRIORITY = Number(process.env.PRIORITY_FEE_MICROLAMPORTS ?? 50_000);

/** What we persist in positions.sim_state for dry-run positions. */
interface SimState {
  bins: Bin[];
  activeId: number;
  depositedY: number;
  claimedFeesY: number;
  peakY: number;
  entryActiveId: number;
  lastFlipActiveId: number | null;
  lowerBinId: number;
  upperBinId: number;
  flips: number;
}

/**
 * manager — runs the position-management loop (HANDOFF §3): TP / SL / trailing
 * and the flip modes, on every open position, every MANAGER_TICK_MS.
 *
 * Dry-run: each position is a virtual bin-level model fed by the REAL pool
 * price, so flips and exits happen exactly when they would live.
 * Live: decisions are computed from on-chain bins and queued for the executor,
 * which re-checks them on chain before acting (one action per position per bin).
 */
await runService("manager", async ({ config, log }) => {
  const { db, ping, close } = createDb(config.DATABASE_URL, { max: 3 });
  const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const notifications = new Queue<NotificationJob>(QUEUES.NOTIFICATIONS, { connection });
  const management = new Queue<ManagementJob>(QUEUES.MANAGEMENT, { connection });
  opens = new Queue<OpenJob>(QUEUES.OPEN, { connection });
  const swapback = new Queue<SwapBackJob>(QUEUES.SWAPBACK, { connection });
  // Read-only: the owner key is irrelevant for price/position reads.
  const builder = new DlmmTxBuilder(createConnection(config.SOLANA_RPC_URL), PublicKey.default);
  const dryRun = config.mode === "dry_run";
  const rpc = new SolanaRpc(config.SOLANA_RPC_URL, { retries: 3 });

  let running = false;
  let stopped = false;
  let moved = false;
  let timer: NodeJS.Timeout | null = null;
  const notifyFn = (userId: string, text: string) => notifications.add("notify", { userId, text, kind: "manage" }, { removeOnComplete: 1000 }).then(() => undefined);
  // Position management runs on its own: the slower chain work (finding user-opened positions, the per-position
  // transaction ledger) used to run in the same tick, and with a busy leader the ledger alone could hold the
  // next management turn for minutes, leaving a fresh copy unread (no value, no bins, no TP/SL).
  const tick = async () => {
    if (running) return;
    running = true;
    let watchdog: NodeJS.Timeout | undefined;
    try {
      // A hung RPC call must not stop management for good: give up on the turn after TICK_WATCHDOG_MS.
      moved = await Promise.race([
        manageAll(db, builder, dryRun, log, notifyFn, management, BigInt(config.COMPOUND_MIN_LAMPORTS)),
        new Promise<boolean>((_, reject) => {
          watchdog = setTimeout(() => reject(new Error(`tick took longer than ${TICK_WATCHDOG_MS / 1000}s`)), TICK_WATCHDOG_MS);
        }),
      ]);
    } catch (err) {
      log.error({ err: (err as Error).message }, "tick failed");
    } finally {
      clearTimeout(watchdog);
      running = false;
    }
  };
  const loop = async () => {
    await tick();
    if (!stopped) timer = setTimeout(() => void loop(), moved ? FAST_TICK_MS : TICK_MS);
  };
  void loop();
  /** A background job that never overlaps itself and never delays management. */
  const background = (name: string, everyMs: number, firstMs: number, run: () => Promise<unknown>) => {
    let t: NodeJS.Timeout | null = null;
    const go = async () => {
      const started = Date.now();
      await run().catch((err) => log.warn({ err: (err as Error).message }, `${name} failed`));
      if (Date.now() - started > 60_000) log.warn({ ms: Date.now() - started }, `${name} slow`);
      if (!stopped) t = setTimeout(() => void go(), everyMs);
    };
    t = setTimeout(() => void go(), firstMs);
    return () => t && clearTimeout(t);
  };
  const bgStops: Array<() => void> = [];
  if (!dryRun) {
    // Live only: find positions the user opened themselves in the bot wallet (~every 2 min).
    bgStops.push(background("discovery", 120_000, 5_000, () => discoverManual(db, builder, log, notifyFn)));
    // Each position's real in / out / fees from its own transactions (portfolio numbers).
    bgStops.push(background("ledger sync", 30_000, 15_000, () => syncLedgers(db, rpc, builder, log)));
    // Positions we recorded as CLOSED whose account is still on chain (rent + unclaimed fees left behind).
    bgStops.push(background("leftover check", 10 * 60_000, 60_000, () => checkLeftovers(db, builder, log, notifyFn)));
    // Tokens of our closed positions still in the wallet: sold back to SOL automatically until sold.
    bgStops.push(background("stranded tokens", 10 * 60_000, 3 * 60_000, () => sellStrandedTokens(db, builder, swapback, log, notifyFn)));
    // Open rows with no position of ours on chain: nothing to manage, close the record (once, with a notice).
    bgStops.push(background("unopened check", 120_000, 30_000, () => closeUnopened(db, log, notifyFn)));
    // Cleanup requests from the CLI (position:close-leftover) → the executor, which holds the key.
    bgStops.push(
      background("leftover requests", 60_000, 20_000, async () => {
        const reqs = await db
          .select({ id: schema.txs.id, positionId: schema.txs.positionId })
          .from(schema.txs)
          .where(and(eq(schema.txs.reason, "leftover_cleanup"), eq(schema.txs.status, "planned"), eq(schema.txs.dryRun, false)));
        for (const r of reqs) {
          if (!r.positionId) continue;
          await management.add("manage", { positionId: r.positionId, kind: "close", reason: "leftover_cleanup", activeId: 0 }, { jobId: `leftover_${r.id}`, attempts: 1, removeOnComplete: { age: 86_400 }, removeOnFail: { age: 86_400 } });
        }
      }),
    );
  }

  // Smart LP index (market data for the removed Smart LP / Discover pages). Off by default since the pages
  // were removed (user, 15 Dec 2026): it spends RPC on getProgramAccounts. SMART_LP_INTERVAL_MS > 0 turns it on.
  const smart = new SmartLpIndexer(db, config.SOLANA_RPC_URL, log);
  const smartMs = Number(process.env.SMART_LP_INTERVAL_MS ?? 0);
  const smartTimer = smartMs > 0 ? setInterval(() => void smart.run(), smartMs) : null;
  if (smartMs > 0) setTimeout(() => void smart.run(), 20_000);

  await ping();
  return {
    checks: { postgres: ping, redis: async () => void (await connection.ping()) },
    cleanups: [() => { stopped = true; if (timer) clearTimeout(timer); bgStops.forEach((f) => f()); }, () => smartTimer && clearInterval(smartTimer), () => close(), async () => void (await connection.quit()), () => notifications.close(), () => management.close(), () => opens.close()],
  };
});

async function manageAll(
  db: Db,
  builder: DlmmTxBuilder,
  dryRun: boolean,
  log: Logger,
  notify: (userId: string, text: string) => Promise<void>,
  management: Queue<ManagementJob>,
  compoundMin: bigint,
): Promise<boolean> {
  if (dryRun) {
    // LP Agent: an empty copy whose funding never came is closed after ~1 minute.
    const stale = await db
      .update(schema.positions)
      .set({ state: "CLOSED", closedAt: new Date(), closeReason: "unfunded_empty" })
      .where(and(eq(schema.positions.state, "OPENING"), eq(schema.positions.dryRun, true), eq(schema.positions.depositedSol, 0n), lt(schema.positions.openedAt, new Date(Date.now() - 60_000))))
      .returning({ id: schema.positions.id, userId: schema.positions.userId });
    for (const p of stale) await notify(p.userId, "[DENEME] Fonlama gelmedi: boş kopya 1 dk sonra kapatılırdı (rent geri alınır).");
  }

  if (!dryRun) {
    // Live empty copies left behind (a half-failed open, or a close_empty job that was lost): close them and get the
    // rent back. The executor re-checks the chain; a copy that does hold liquidity is marked funded instead.
    const empty = await db
      .select({ id: schema.positions.id })
      .from(schema.positions)
      .where(and(eq(schema.positions.state, "OPENING"), eq(schema.positions.dryRun, false), eq(schema.positions.depositedSol, 0n), isNotNull(schema.positions.ourPosition), isNull(schema.positions.fundedAt), lt(schema.positions.openedAt, new Date(Date.now() - 3 * 60_000))))
      .catch(() => []);
    for (const e of empty) {
      await management
        .add("manage", { positionId: e.id, kind: "close_empty", reason: "unfunded_empty", activeId: 0 }, { jobId: `mgmt_${e.id}_close_empty_sweep`, attempts: 3, backoff: { type: "exponential", delay: 30_000 }, removeOnComplete: true, removeOnFail: 100 })
        .catch(() => undefined);
    }
  }

  // Fund protection and DAMM V2 / DLMM Pro exits run every tick, whether or not there are DLMM positions.
  // Each is isolated: a failure in one of them (an RPC error, a query on a new enum value before the migration ran)
  // used to fail the whole tick, so no DLMM position was read at all: every value, fee and range in the panel
  // stayed "—" and TP/SL/flips stopped.
  let tripped = new Set<string>();
  try {
    tripped = await fundProtectionTick(db, builder, dryRun, log, notify);
  } catch (err) {
    log.error({ err: (err as Error).message }, "fund protection check failed");
  }
  if (!dryRun) await manageDammLive(db, management, log, tripped).catch((err) => log.error({ err: (err as Error).message }, "DAMM V2 / DLMM Pro management failed"));

  const rows = await db
    .select()
    .from(schema.positions)
    .leftJoin(schema.copySettings, eq(schema.copySettings.leaderId, schema.positions.leaderId))
    .leftJoin(schema.leaders, eq(schema.leaders.id, schema.positions.leaderId))
    .where(and(eq(schema.positions.state, "ACTIVE"), eq(schema.positions.dryRun, dryRun), inArray(schema.positions.protocol, ["dlmm"])));
  if (!rows.length) return false;

  const pools = new Map<string, PoolInfo>();
  for (const pool of new Set(rows.map((r) => r.positions.pool))) {
    try {
      pools.set(pool, await builder.poolInfo(pool));
    } catch (err) {
      log.warn({ pool, err: (err as Error).message }, "pool read failed");
    }
  }

  const manual = new Map((await db.select().from(schema.manualSettings)).map((m) => [m.userId, m]));
  let moved = false;
  for (const [pool, info] of pools) {
    const prev = lastActive.get(pool);
    if (prev !== undefined && prev !== info.activeBinId) moved = true;
    lastActive.set(pool, info.activeBinId);
  }


  for (const { positions: pos, copy_settings: copySet, leaders: leader } of rows) {
    const info = pools.get(pos.pool);
    if (!info || !info.solIsY) continue; // stage 4 models SOL-as-Y pools (all of Karınca's so far)
    // Copies use their leader's settings; positions the user opened use manual_settings.
    const m = pos.leaderId ? null : manual.get(pos.userId);
    if (!pos.leaderId && pos.origin !== "panel" && pos.origin !== "telegram" && m && !m.enabled) continue;
    const cs = copySet ?? (m ? { ...m } : null);
    // Positions we opened on request carry their own rules; copies follow the leader's settings.
    // Panel/Telegram opens and adopted own positions ("manual") carry their own settings (editable per position).
    const own = !pos.leaderId && (pos.origin === "panel" || pos.origin === "telegram" || pos.origin === "manual");
    const mode = own ? pos.managementMode : (cs?.managementMode ?? pos.managementMode);
    // LP Agent: TP/SL saved on the copy at open win over today's settings.
    const exits = pos.exitRulesSaved ? exitRulesOf(pos) : exitRulesOf(cs);
    const flip = flipParamsFrom(own ? (pos.managementParams ?? cs?.managementParams) : cs?.managementParams);
    const label = leader?.label ?? (pos.origin === "telegram" ? "Telegram" : pos.origin === "panel" ? "Panel" : "manuel");
    const compoundMinutes = own ? (pos.feeMode === "hold" ? null : pos.compoundMinutes) : (cs?.compoundIntervalMinutes ?? null);

    if (!dryRun) {
      // One unreadable position must not stop the others.
      await manageLive(db, builder, pos, mode, exits, flip, management, log, compoundMinutes, compoundMin, tripped.has(pos.userId)).catch((err) =>
        log.warn({ position: pos.id, err: (err as Error).message }, "live position read failed"),
      );
      continue;
    }

    let sim = (pos.simState as SimState | null) ?? initSim(pos, info);
    // Mirror adds the executor recorded since the last tick into the model.
    const deposited = Number(pos.depositedSol);
    if (deposited > sim.depositedY) {
      const delta = deposited - sim.depositedY;
      const top = Math.min(sim.upperBinId, info.activeBinId);
      sim = { ...sim, depositedY: deposited, bins: mergeBins(sim.bins, distribute(delta, sim.lowerBinId, top, shapeOf(pos.strategy), "y", top)) };
    }
    sim = { ...sim, bins: applyMove(sim.bins, sim.activeId, info.activeBinId, info.binStep), activeId: info.activeBinId };

    const base: ManagedPosition = { ...sim, binStep: info.binStep };
    const now = Date.now();
    const exitState = advanceExitState(exitStateFrom(pos.exitState), { pnlBps: pnlBps(base).pnlBps, activeId: base.activeId, upperBinId: base.upperBinId, now }, exits);
    const state: ManagedPosition = { ...base, exit: exitState, now };
    const d = decide(state, mode, exits, flip);
    sim.peakY = Math.max(sim.peakY, d.valueY);

    if (d.do === "flip" && tripped.has(pos.userId)) {
      // LP Agent: once the loss limit is hit, only exits keep running.
    } else if (d.do === "flip") {
      const next = applyFlip(state, d);
      sim = { ...sim, bins: next.bins, lastFlipActiveId: next.lastFlipActiveId, lowerBinId: next.lowerBinId, upperBinId: next.upperBinId, flips: sim.flips + 1 };
      await record(db, pos, `flip_${pos.id}_${info.activeBinId}`, "flip", d);
      await notify(pos.userId, describeFlip(label, pos.pool, d, flip.thresholdBps));
      log.info({ position: pos.id, kind: d.kind, dropBps: d.dropBps }, "flip (dry-run)");
    }

    if (d.do === "reshape" && !tripped.has(pos.userId)) {
      // Precision Hybrid / RL: same range, liquidity redistributed 50% spot + 50% bid-ask around the new price.
      sim = { ...sim, bins: hybridBins(sim.lowerBinId, sim.upperBinId, info.activeBinId, { x: totalX(sim.bins), y: totalY(sim.bins) }, info.binStep), lastFlipActiveId: info.activeBinId };
      await record(db, pos, `reshape_${pos.id}_${info.activeBinId}`, "reshape", d);
      await notify(pos.userId, `[DENEME] ${label}: Precision Hybrid reshape ${pos.pool.slice(0, 6)}… → fiyat ${d.movedBins} bin kaydı; likidite aynı aralıkta yeni fiyatın etrafına %50 spot + %50 bid-ask olarak yeniden dağıtılırdı.`);
    }

    if (d.do === "rebalance" && !tripped.has(pos.userId)) {
      // Auto-rebalance: everything moves, same width, to the other side of the new price (no swap).
      const side = d.direction === "up" ? "y" : "x";
      const amount = side === "y" ? totalY(sim.bins) : totalX(sim.bins);
      sim = { ...sim, bins: distribute(amount, d.from, d.to, d.shape, side, info.activeBinId), lowerBinId: d.from, upperBinId: d.to, entryActiveId: info.activeBinId, lastFlipActiveId: null };
      await record(db, pos, `rebalance_${pos.id}_${info.activeBinId}`, "rebalance", d);
      await notify(pos.userId, `[DENEME] ${label}: Auto-rebalance ${d.direction === "up" ? "yukarı" : "aşağı"} ${pos.pool.slice(0, 6)}… → aralık ${d.from}..${d.to} bin'lerine taşınırdı (${d.direction === "up" ? "SOL fiyatın altına" : "token fiyatın üstüne"}, ${d.shape}, swap yok).`);
    }

    if (d.do === "close") {
      await db
        .update(schema.positions)
        .set({ state: "CLOSED", closedAt: new Date(), closeReason: d.reason, simState: sim as never, currentValueSol: String(d.valueY / 1e9), lastManagedAt: new Date(), ...geometry(info) })
        .where(eq(schema.positions.id, pos.id));
      await record(db, pos, `close_${pos.id}`, "close", d);
      await notify(pos.userId, `[DENEME] ${label}: ${reasonTr(d.reason)} → pozisyonu kapatırdım (PnL %${(d.pnlBps / 100).toFixed(2)}, ${(d.valueY / 1e9).toFixed(4)} SOL)`);
      const again = reopenJob(pos.autoReopen, pos.id, d.reason, d.valueY);
      if (again) {
        await opens.add("open", again, { jobId: `open_${again.requestId}`, delay: REOPEN_DELAY_MS, attempts: 1, removeOnComplete: { age: 86_400 } });
        await notify(pos.userId, `[DENEME] ${label}: AUTO açık → aynı havuzda 1 dk sonra yeniden açılırdı (kalan ${again.autoReopen?.left ?? 0} tekrar).`);
      }
      log.info({ position: pos.id, reason: d.reason, pnlBps: d.pnlBps }, "close (dry-run)");
      continue;
    }

    await db
      .update(schema.positions)
      .set({ simState: sim as never, exitState: exitState as never, peakValue: String(sim.peakY / 1e9), currentValueSol: String(d.valueY / 1e9), lastManagedAt: new Date(), ...geometry(info) })
      .where(eq(schema.positions.id, pos.id));
    await snapshot(db, pos, d.valueY);
  }
  return moved;
}

/** Pool tokens and bin geometry for the portfolio (range vs price, token names). */
function geometry(info: PoolInfo) {
  return { mintX: info.mintX, mintY: info.mintY, binStep: info.binStep, activeBinId: info.activeBinId };
}

/** One pnl_snapshots row per position every ~5 minutes (for the Analysis chart). */
const lastSnap = new Map<string, number>();
async function snapshot(db: Db, pos: typeof schema.positions.$inferSelect, valueY: number) {
  const now = Date.now();
  if (now - (lastSnap.get(pos.id) ?? 0) < 5 * 60_000) return;
  lastSnap.set(pos.id, now);
  await db.insert(schema.pnlSnapshots).values({ userId: pos.userId, positionId: pos.id, valueSol: BigInt(Math.round(valueY)), activeBinId: null });
}

function initSim(pos: typeof schema.positions.$inferSelect, info: PoolInfo): SimState {
  const entry = pos.entryActiveBinId ?? info.activeBinId;
  const lower = pos.lowerBinId ?? entry - 68;
  const upper = pos.upperBinId ?? entry;
  const top = Math.min(upper, entry);
  const deposited = Number(pos.depositedSol);
  return {
    bins: distribute(deposited, lower, top, shapeOf(pos.strategy), "y", top),
    activeId: entry,
    depositedY: deposited,
    claimedFeesY: 0,
    peakY: deposited,
    entryActiveId: entry,
    lastFlipActiveId: null,
    lowerBinId: lower,
    upperBinId: upper,
    flips: 0,
  };
}

async function record(db: Db, pos: typeof schema.positions.$inferSelect, key: string, kind: "flip" | "close" | "reshape" | "rebalance", d: Decision) {
  await db
    .insert(schema.txs)
    .values({
      userId: pos.userId,
      positionId: pos.id,
      idempotencyKey: key,
      kind,
      status: "planned",
      dryRun: pos.dryRun,
      reason: d.do === "close" ? d.reason : d.do === "flip" ? `${d.kind}_flip` : d.do === "reshape" ? "rl_reshape" : d.do === "rebalance" ? `auto_rebalance_${d.direction}` : null,
      plan: JSON.parse(JSON.stringify(d)),
    })
    .onConflictDoNothing();
}

const shapeOf = (s: string | null): Shape => (s === "spot" || s === "curve" || s === "bid_ask" ? s : "spot");

const reasonTr = closeReasonTr;

function describeFlip(label: string, pool: string, d: Extract<Decision, { do: "flip" }>, thresholdBps: number) {
  if (d.kind === "back") {
    return `[DENEME] ${label}: geri flip ${pool.slice(0, 6)}… → fiyat son flip'ten %${(d.dropBps / 100).toFixed(1)} yükseldi (flip öncesi seviye); ${d.withdraw.from}..${d.withdraw.to} bin'lerine dönen SOL çekilip aynı bin'lere fiyatın altına Bid-Ask (ilk şekil) olarak konurdu. PnL %${(d.pnlBps / 100).toFixed(2)}`;
  }
  const kind = d.kind === "staged" ? `kademeli flip (eşik %${thresholdBps / 100})` : "dipte flip";
  return `[DENEME] ${label}: ${kind} ${pool.slice(0, 6)}… → fiyat %${(-d.dropBps / 100).toFixed(1)} düştü; ${d.withdraw.from}..${d.withdraw.to} bin'lerindeki token çekilip ${d.ask.from}..${d.ask.to} aralığına (fiyatın üstü, ${d.ask.shape}) konurdu. Aşağıdaki SOL bin'lerine dokunulmaz. PnL %${(d.pnlBps / 100).toFixed(2)}`;
}

async function manageLive(
  db: Db,
  builder: DlmmTxBuilder,
  pos: typeof schema.positions.$inferSelect,
  mode: ManagementMode,
  exits: ExitRules,
  flip: FlipParams,
  management: Queue<ManagementJob>,
  log: Logger,
  compoundMinutes: number | null,
  compoundMin: bigint,
  fundProtectionTripped = false,
) {
  if (!pos.ourPosition) return;
  // An auto-rebalance that stopped half-way (old range closed, new one not funded yet): finish it.
  const [unfinished] = await db
    .select({ id: schema.txs.id, updatedAt: schema.txs.updatedAt })
    .from(schema.txs)
    .where(and(eq(schema.txs.positionId, pos.id), eq(schema.txs.kind, "rebalance"), inArray(schema.txs.status, ["planned", "submitted"]), sql`${schema.txs.plan}->>'stage' in ('removed', 'opened')`))
    .limit(1);
  if (unfinished) {
    if (Date.now() - unfinished.updatedAt.getTime() > 2 * 60_000) {
      const slot = Math.floor(Date.now() / (5 * 60_000));
      await management.add("manage", { positionId: pos.id, kind: "rebalance", reason: "auto_rebalance_resume", activeId: 0 }, { jobId: `mgmt_${pos.id}_rebalance_resume_${slot}`, attempts: 1, removeOnComplete: { age: 86_400 } });
    }
    return;
  }
  // A transaction of this position is in flight (open, copy add/remove, flip…): what the chain shows now is a
  // half-done state (mid-flip the token sits in the wallet). Don't record it, don't decide on it.
  const activity = await positionActivity(db, pos.id);
  if (activity.busy) return;
  const read = await readLivePosition(builder, pos, activity.lastActionAt);
  const { activeId, binStep, feeX, feeY, pnlKnown } = read;
  // Nothing readable in the bins (RPC lag right after open, or really emptied): keep the last good value.
  // Writing 0 here is what showed a fresh position as −100% in the panel.
  if (!(valueInY(read.state.bins, read.state.activeId, read.state.binStep) > 0)) {
    log.warn({ position: pos.id }, "position read shows no liquidity; value not updated, no decision");
    return;
  }
  // Right after an open / any action the RPC may still show the old state: no exits or flips for SETTLE_MS.
  const since = Math.max(activity.lastActionAt?.getTime() ?? 0, pos.fundedAt?.getTime() ?? 0, pos.openedAt?.getTime() ?? 0);
  const settling = Date.now() - since < SETTLE_MS;
  // Exit memory (bounce low, time above range) only moves on trusted reads: not while settling, not on an unknown basis.
  const now = Date.now();
  const prevExit = exitStateFrom(pos.exitState);
  const exitState = settling || !pnlKnown ? prevExit : advanceExitState(prevExit, { pnlBps: pnlBps(read.state).pnlBps, activeId, upperBinId: read.state.upperBinId, now }, exits);
  const state: ManagedPosition = { ...read.state, exit: exitState, now, lastActionAt: activity.lastActionAt?.getTime() ?? null };
  // PnL basis unknown (an old withdrawal was never measured): flips/compound go on, TP/SL wait for the chain ledger.
  const raw = decide(state, mode, pnlKnown ? exits : NO_EXITS, flip);
  let d: Decision = settling ? { do: "hold", pnlBps: raw.pnlBps, valueY: raw.valueY } : raw;
  // An exit must be seen on two consecutive reads before it is sent: one bad read never closes a position.
  if (d.do === "close") {
    const prev = exitSeen.get(pos.id);
    exitSeen.set(pos.id, d.reason);
    if (prev !== d.reason) {
      log.info({ position: pos.id, reason: d.reason, pnlBps: d.pnlBps }, "exit condition seen, confirming on the next read");
      d = { do: "hold", pnlBps: d.pnlBps, valueY: d.valueY };
    }
  } else exitSeen.delete(pos.id);
  const peak = Math.max(state.peakY, d.valueY);
  const unclaimed = Number(feeY) + Number(feeX) * Math.pow(1 + binStep / 10_000, activeId);
  const info = await builder.poolInfo(pos.pool);
  await db
    .update(schema.positions)
    .set({
      peakValue: String(peak / 1e9),
      exitState: exitState as never,
      currentValueSol: String(d.valueY / 1e9),
      lastManagedAt: new Date(),
      ...geometry(info),
      unclaimedFeeSol: String(unclaimed / 1e9),
      chainBins: state.bins.filter((b) => b.x > 0 || b.y > 0).map((b) => ({ id: b.id, x: Number(b.x), y: Number(b.y) })),
    })
    .where(eq(schema.positions.id, pos.id));
  await snapshot(db, pos, d.valueY);
  // Loss limit hit: exits only (no flips, no compounds), like LP Agent.
  if (fundProtectionTripped && d.do !== "close") return;
  if (d.do === "hold") {
    // Settling, or an exit waiting for its second read: no compound either.
    if (settling || raw.do === "close") return;
    const c = shouldCompound({ feeX, feeY, activeId, binStep, lastCompoundAt: pos.lastCompoundAt, openedAt: pos.openedAt, intervalMinutes: compoundMinutes, minLamports: compoundMin, widthBins: state.upperBinId - state.lowerBinId + 1, priorityMicroLamports: PRIORITY });
    if (c.do === "compound") {
      // No interval (HawkFi): one job per 5-min slot, so a claim/compound is never queued twice in a row.
      const slot = Math.floor(Date.now() / COMPOUND_MIN_GAP_MS);
      if (pos.feeMode === "sell") {
        // "Fee'leri sürekli sat": claim and sell the token fees to SOL instead of compounding.
        await management.add("manage", { positionId: pos.id, kind: "claim", reason: "auto_claim_sell", activeId, manual: true, swapToSol: true }, { jobId: `mgmt_${pos.id}_claim_${slot}`, attempts: 2, backoff: { type: "exponential", delay: 5_000 }, removeOnComplete: { age: 86_400 } });
      } else {
        await management.add("manage", { positionId: pos.id, kind: "compound", reason: "auto_compound", activeId }, { jobId: `mgmt_${pos.id}_compound_${slot}`, attempts: 2, backoff: { type: "exponential", delay: 5_000 }, removeOnComplete: { age: 86_400 } });
      }
      log.info({ position: pos.id, feesSol: Number(c.feesValueY) / 1e9 }, "compound queued");
    }
    return;
  }
  const kind = d.do;
  const reason = d.do === "close" ? d.reason : d.do === "reshape" ? "rl_reshape" : d.do === "rebalance" ? `auto_rebalance_${d.direction}` : `${d.kind}_flip`;
  await management.add(
    "manage",
    { positionId: pos.id, kind, reason, activeId },
    // One action per position per active bin; exits are retried, flips re-decided next tick.
    { jobId: `mgmt_${pos.id}_${kind}_${activeId}`, attempts: kind === "close" ? 5 : 2, backoff: { type: "exponential", delay: 5_000 }, removeOnComplete: { age: 86_400 } },
  );
  log.info({ position: pos.id, kind, reason, activeId, pnlBps: d.pnlBps }, "live decision queued");
}

/**
 * Adopt positions in the bot wallet that we did not open (the user opened them
 * in Phantom), and close our records of positions that vanished on chain.
 * PnL of an adopted position is measured from its value at adoption.
 */
const adoption = new AdoptionGate();
const botCreated = new Set<string>();
const skippedSolX = new Set<string>();

async function discoverManual(db: Db, builder: DlmmTxBuilder, log: Logger, notify: (userId: string, text: string) => Promise<void>) {
  const wallets = await db.select().from(schema.agentWallets);
  for (const w of wallets) {
    const onChain = await builder.listPositions(new PublicKey(w.publicKey));
    // listPositions reads DLMM only: DAMM V2 rows must not be judged against it.
    const known = await db.select().from(schema.positions).where(and(eq(schema.positions.userId, w.userId), eq(schema.positions.dryRun, false), eq(schema.positions.protocol, "dlmm")));
    const byAddress = new Map(known.filter((k) => k.ourPosition).map((k) => [k.ourPosition!, k]));
    const live = new Set(onChain.map((p) => p.position));

    // Closed from outside (e.g. the user closed it in Phantom).
    // The wallet-wide list can come back incomplete (RPC limits, indexing lag after an open): a missing entry is
    // only a hint. The position is closed only when its own account is verifiably gone, and never in its first 5 min.
    for (const k of known) {
      if (k.state !== "ACTIVE" || !k.ourPosition || live.has(k.ourPosition)) continue;
      if (Date.now() - (k.openedAt?.getTime() ?? 0) < 5 * 60_000) continue;
      // A rebalance (close + reopen) or close of this very position may be under way: its row is updated after.
      const [moving] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.txs)
        .where(
          and(
            eq(schema.txs.positionId, k.id),
            inArray(schema.txs.status, ["planned", "submitted"]),
            // An unfinished auto-rebalance holds the money between the old and the new account: never "closed".
            or(gt(schema.txs.createdAt, new Date(Date.now() - 30 * 60_000)), eq(schema.txs.kind, "rebalance")),
          ),
        );
      if ((moving?.n ?? 0) > 0) continue;
      const account = await builder.connection.getAccountInfo(new PublicKey(k.ourPosition), "confirmed").catch(() => undefined);
      if (account !== null) continue; // still exists, or unreadable (undefined): leave it
      await db.update(schema.positions).set({ state: "CLOSED", closedAt: new Date(), closeReason: "closed_externally" }).where(eq(schema.positions.id, k.id));
      log.info({ position: k.ourPosition }, "position closed outside the bot");
    }

    const [m] = await db.select().from(schema.manualSettings).where(eq(schema.manualSettings.userId, w.userId));
    // Judged per position (adopt.ts): seen unknown for 2+ min and not created by one of our own transactions.
    const ready = new Set(adoption.seen(onChain.filter((p) => !byAddress.has(p.position)).map((p) => p.position)));
    for (const p of onChain) {
      if (byAddress.has(p.position) || !ready.has(p.position) || botCreated.has(p.position)) continue;
      const created = await creationSignature((before) =>
        builder.connection.getSignaturesForAddress(new PublicKey(p.position), { before, limit: 1000 }, "confirmed"),
      ).catch(() => null);
      if (!created) continue; // history unreadable: try next scan
      const [ours] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.txs)
        .where(and(eq(schema.txs.userId, w.userId), sql`(${schema.txs.signature} = ${created} or ${schema.txs.plan}->'signatures' @> ${JSON.stringify([created])}::jsonb)`));
      if ((ours?.n ?? 0) > 0) {
        botCreated.add(p.position);
        log.warn({ position: p.position, created }, "unrecorded position created by the bot itself (interrupted open?): recorded as a leftover");
        // Not the user's position, so not adopted; but it must not be invisible either (LP Agent lists it):
        // a CLOSED row makes it show in Open Positions as "still open on chain", closable with Zap out.
        const info = await builder.poolInfo(p.pool).catch(() => null);
        await db
          .insert(schema.positions)
          .values({ userId: w.userId, agentWalletId: w.id, protocol: "dlmm", pool: p.pool, ourPosition: p.position, state: "CLOSED", dryRun: false, managementMode: "mirror", origin: "manual", mintX: info?.mintX ?? null, mintY: info?.mintY ?? null, binStep: info?.binStep ?? null, lowerBinId: p.lower, upperBinId: p.upper, closedAt: new Date(), closeReason: "leftover_unrecorded" })
          .catch((err) => log.warn({ err, position: p.position }, "could not record leftover position"));
        await notify(w.userId, `⚠️ Bot cüzdanında kayıtta olmayan bir pozisyon bulundu (${p.position.slice(0, 6)}…, yarıda kalmış bir açılış olabilir). Portfolio → Open Positions'ta "zincirde açık" olarak görünüyor; ⋮ → Zap out ile kapatabilirsin.`);
        continue;
      }
      // The user's own position: adopted only when Manage Manual Position is on.
      if (m && !m.enabled) continue;
      const info = await builder.poolInfo(p.pool);
      if (!info.solIsY) {
        if (!skippedSolX.has(p.position)) {
          skippedSolX.add(p.position);
          await notify(w.userId, `⚠️ Bot cüzdanında ${p.pool.slice(0, 6)}… havuzunda bir pozisyon bulundu ama bu havuzda SOL ikinci token değil (SOL/X sırası); bu tür havuzlar henüz otomatik yönetilemiyor.`);
        }
        continue;
      }
      const pb = await builder.positionBins(p.pool, p.position);
      const value = valueInY(pb.bins, info.activeBinId, info.binStep);
      const [row] = await db
        .insert(schema.positions)
        .values({
          userId: w.userId,
          leaderId: null,
          agentWalletId: w.id,
          protocol: "dlmm",
          pool: p.pool,
          ourPosition: p.position,
          state: "ACTIVE",
          dryRun: false,
          managementMode: m?.managementMode ?? "staged_flip",
          managementParams: (m?.managementParams as Record<string, unknown> | null | undefined) ?? {},
          // Settings are copied at adoption (like a copy's TP/SL); each position is then edited on its own.
          origin: "manual",
          compoundMinutes: m?.compoundIntervalMinutes ?? null,
          // AA (claim + sell to SOL) instead of AC when chosen in Manage Manual Position.
          feeMode: (m?.managementParams as { feeAccumulate?: boolean } | null | undefined)?.feeAccumulate ? "sell" : null,
          lowerBinId: p.lower,
          upperBinId: p.upper,
          entryActiveBinId: info.activeBinId,
          depositedSol: BigInt(Math.round(value)),
          fundedAt: new Date(),
          openedAt: new Date(),
          peakValue: String(value / 1e9),
          takeProfitBps: m?.takeProfitBps ?? null,
          stopLossBps: m?.stopLossBps ?? null,
          trailingStopBps: m?.trailingStopBps ?? null,
          slBounceBps: m?.slBounceBps ?? null,
          hardStopBps: m?.hardStopBps ?? null,
          oorAboveMinutes: m?.oorAboveMinutes ?? null,
          exitRulesSaved: true,
          // Chain data at adoption, so the panel shows bins, range and composition before the first management read.
          ...geometry(info),
          currentValueSol: String(value / 1e9),
          unclaimedFeeSol: String((Number(pb.feeY) + Number(pb.feeX) * Math.pow(1 + info.binStep / 10_000, info.activeBinId)) / 1e9),
          chainBins: pb.bins.filter((b) => b.x > 0 || b.y > 0),
          lastManagedAt: new Date(),
        })
        .onConflictDoNothing()
        .returning({ id: schema.positions.id });
      if (!row) continue;
      log.info({ position: p.position, pool: p.pool, valueSol: value / 1e9 }, "manual position adopted");
      await notify(w.userId, `🧭 Bot cüzdanında yeni pozisyon bulundu ve yönetime alındı: ${p.pool.slice(0, 6)}… (${(value / 1e9).toFixed(4)} SOL, mod ${m?.managementMode ?? "staged_flip"}). PnL bu değerden ölçülecek.`);
    }
  }
}

/**
 * Fund protection (LP Agent): realized PnL of copies closed since the count
 * started, measured from its peak. Trips → new opens/adds/compounds/rebalances
 * and flips stop; exits keep following leaders. Returns the users tripped now.
 */
async function fundProtectionTick(
  db: Db,
  builder: DlmmTxBuilder,
  dryRun: boolean,
  log: Logger,
  notify: (userId: string, text: string) => Promise<void>,
): Promise<Set<string>> {
  const tripped = new Set<string>();
  const risks = await db.select().from(schema.userRiskSettings).where(eq(schema.userRiskSettings.fundProtectionEnabled, true));
  for (const r of risks) {
    if (r.fundProtectionTrippedAt) {
      tripped.add(r.userId);
      continue;
    }
    const since = r.fundProtectionSince ?? new Date();
    if (!r.fundProtectionSince) await db.update(schema.userRiskSettings).set({ fundProtectionSince: since }).where(eq(schema.userRiskSettings.userId, r.userId));
    const mine = await db.select().from(schema.positions).where(and(eq(schema.positions.userId, r.userId), eq(schema.positions.dryRun, dryRun)));
    // Same PnL as the panel: chain ledger once synced after the close, else value + taken out − deposited.
    // A copy whose PnL is unknown (partial remove never measured) is left out, never counted as a loss.
    const realized = mine
      .filter((p) => p.state === "CLOSED" && p.leaderId && p.closedAt && p.closedAt >= since)
      .reduce((s, p) => s + (closedPnlLamports(p) ?? 0n), 0n);
    let netWorth = mine.filter((p) => p.state === "ACTIVE" && p.currentValueSol !== null).reduce((s, p) => s + BigInt(Math.round(Number(p.currentValueSol) * 1e9)), 0n);
    if (!dryRun) {
      const [w] = await db.select().from(schema.agentWallets).where(eq(schema.agentWallets.userId, r.userId));
      if (w) netWorth += BigInt(await builder.connection.getBalance(new PublicKey(w.publicKey)).catch(() => 0));
    }
    if (r.fundProtectionLossSol === null && netWorth === 0n) continue; // nothing to size the limit from yet
    const st = evaluateFundProtection({
      realizedLamports: realized,
      peakLamports: r.fundProtectionPeakLamports,
      limitLamports: r.fundProtectionLossSol,
      lossBps: r.fundProtectionLossBps,
      netWorthLamports: netWorth,
    });
    await db
      .update(schema.userRiskSettings)
      .set({
        fundProtectionPeakLamports: st.peakLamports,
        fundProtectionLossSol: st.limitLamports,
        ...(st.tripped ? { fundProtectionTrippedAt: new Date() } : {}),
      })
      .where(eq(schema.userRiskSettings.userId, r.userId));
    if (st.tripped) {
      tripped.add(r.userId);
      log.warn({ userId: r.userId, drawdownSol: Number(st.drawdownLamports) / 1e9 }, "fund protection tripped");
      await notify(r.userId, `🛑 Zarar limiti doldu: kapanan kopyalardaki kayıp zirveden ${(Number(st.drawdownLamports) / 1e9).toFixed(4)} SOL (limit ${(Number(st.limitLamports) / 1e9).toFixed(4)} SOL). Yeni açma/ekleme/compound/flip durdu, çıkışlar liderleri takip ediyor. Panelden "Devam et" ile yeniden başlatabilirsiniz.`);
    }
  }
  return tripped;
}

let dammBuilder: DammTxBuilder | null = null;
let proBuilder: DlmmProTxBuilder | null = null;
/**
 * DAMM V2 copies (live): track value, and apply the TP/SL/trailing saved on the
 * copy at open (LP Agent applies exit rules to every copy). Execution is queued
 * for the executor, which re-checks on chain.
 */
async function manageDammLive(db: Db, management: Queue<ManagementJob>, log: Logger, _tripped: Set<string>) {
  // DAMM V2 and DLMM Pro copies: value + TP/SL/trailing only (no bins to flip).
  const rows = await db.select().from(schema.positions).where(and(eq(schema.positions.state, "ACTIVE"), eq(schema.positions.dryRun, false), inArray(schema.positions.protocol, ["damm_v2", "dlmm_pro"])));
  if (!rows.length) return;
  dammBuilder ??= new DammTxBuilder(createConnection(process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com"), PublicKey.default);
  proBuilder ??= new DlmmProTxBuilder(createConnection(process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com"), PublicKey.default);
  for (const pos of rows) {
    if (!pos.ourPosition) continue;
    try {
      const activity = await positionActivity(db, pos.id);
      if (activity.busy) continue;
      const value = pos.protocol === "dlmm_pro" ? await proBuilder.positionValue(pos.pool, pos.ourPosition) : await dammBuilder.positionValue(pos.pool, pos.ourPosition);
      // Nothing readable: keep the last value, decide nothing (a 0 read is not a −100% loss).
      if (!(value > 0)) continue;
      const peak = Math.max(pos.peakValue ? Number(pos.peakValue) * 1e9 : value, value);
      await db.update(schema.positions).set({ currentValueSol: String(value / 1e9), peakValue: String(peak / 1e9), lastManagedAt: new Date() }).where(eq(schema.positions.id, pos.id));
      await snapshot(db, pos, value);
      const since = Math.max(activity.lastActionAt?.getTime() ?? 0, pos.fundedAt?.getTime() ?? 0, pos.openedAt?.getTime() ?? 0);
      // Unmeasured withdrawal (legacy) → PnL basis unknown → no TP/SL.
      if (Date.now() - since < SETTLE_MS || pos.withdrawnSol === null) continue;
      // DAMM V2 has no bins: the out-of-range timer does not apply (activeId 0 = upper 0, never "above").
      const exits = pos.exitRulesSaved ? exitRulesOf(pos) : NO_EXITS;
      const base: ManagedPosition = { bins: [{ id: 0, x: 0, y: value }], activeId: 0, binStep: 1, depositedY: Number(pos.depositedSol), claimedFeesY: feesTakenOutLamports(pos), peakY: peak, entryActiveId: 0, lastFlipActiveId: null, lowerBinId: 0, upperBinId: 0 };
      const now = Date.now();
      const exitState = advanceExitState(exitStateFrom(pos.exitState), { pnlBps: pnlBps(base).pnlBps, activeId: 0, upperBinId: 0, now }, exits);
      await db.update(schema.positions).set({ exitState: exitState as never }).where(eq(schema.positions.id, pos.id));
      const d = decide({ ...base, exit: exitState, now }, "mirror", exits);
      if (d.do !== "close") {
        exitSeen.delete(pos.id);
        continue;
      }
      // Two consecutive reads, like DLMM.
      const prev = exitSeen.get(pos.id);
      exitSeen.set(pos.id, d.reason);
      if (prev !== d.reason) continue;
      const slot = Math.floor(Date.now() / 60_000);
      await management.add("manage", { positionId: pos.id, kind: "close", reason: d.reason, activeId: 0 }, { jobId: `mgmt_${pos.id}_close_damm_${slot}`, attempts: 5, backoff: { type: "exponential", delay: 5_000 }, removeOnComplete: { age: 86_400 } });
      log.info({ position: pos.id, reason: d.reason, pnlBps: d.pnlBps }, "damm exit queued");
    } catch (err) {
      log.warn({ position: pos.id, err: (err as Error).message }, "damm position read failed");
    }
  }
}

/**
 * A live row that says open (ACTIVE / OPENING / HOLDING) but has no position address of ours: no copy was ever
 * created on chain for it (or the open never recorded its account). The manager can't read it, so the panel showed
 * "—" for value, fee, PnL and range, and TP/SL/rebalance could never run on it. After 10 min with nothing in flight
 * (DAMM V2 / DLMM Pro first fundings and empty-open checks finish well before that) the record is closed.
 */
export const UNOPENED_GRACE_MS = 10 * 60_000;
async function closeUnopened(db: Db, log: Logger, notify: (userId: string, text: string) => Promise<void>) {
  const old = new Date(Date.now() - UNOPENED_GRACE_MS);
  const rows = await db
    .select({ id: schema.positions.id, userId: schema.positions.userId, pool: schema.positions.pool, leaderPosition: schema.positions.leaderPosition, depositedSol: schema.positions.depositedSol })
    .from(schema.positions)
    .where(and(eq(schema.positions.dryRun, false), inArray(schema.positions.state, ["ACTIVE", "OPENING", "HOLDING"]), isNull(schema.positions.ourPosition), lt(schema.positions.createdAt, old)));
  for (const r of rows) {
    const [busy] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.txs)
      .where(and(eq(schema.txs.positionId, r.id), inArray(schema.txs.status, ["planned", "submitted"]), gte(schema.txs.createdAt, new Date(Date.now() - 30 * 60_000))));
    if ((busy?.n ?? 0) > 0) continue;
    // An empty ledger (written after the close) = "never held liquidity": not listed as a closed position, and its
    // PnL is 0, not "0 − deposited" (a false loss in Historical, Analysis and fund protection).
    const closedAt = new Date();
    await db
      .update(schema.positions)
      .set({ state: "CLOSED", closedAt, closeReason: "not_opened_on_chain", currentValueSol: "0", ledger: { in: 0, out: 0, fee: 0, sigs: {}, at: closedAt.getTime() + 1 } })
      .where(and(eq(schema.positions.id, r.id), isNull(schema.positions.ourPosition)));
    log.warn({ position: r.id, leaderPosition: r.leaderPosition }, "open record without an on-chain position closed");
    if (r.depositedSol > 0n) {
      await notify(r.userId, `⚠️ Açık görünen bir kopyanın zincirde pozisyonu yoktu (havuz ${r.pool.slice(0, 6)}…, lider pozisyonu ${r.leaderPosition?.slice(0, 6) ?? "?"}…). Bot cüzdanından bu kopya için para çıkmadı; kayıt kapatıldı. Copy Logs'ta bu açılışın nedenine bakabilirsin.`);
    }
  }
}

/**
 * A close that did not close: close_position_if_empty succeeds without closing while fees are unclaimed, so the
 * account (rent + fees) stayed on chain while our record said CLOSED, out of every list. Warn once per position.
 */
const leftoverWarned = new Set<string>();
async function checkLeftovers(db: Db, builder: DlmmTxBuilder, log: Logger, notify: (userId: string, text: string) => Promise<void>) {
  const since = new Date(Date.now() - 7 * 86_400_000);
  const settled = new Date(Date.now() - 5 * 60_000);
  const rows = (
    await db
      .select({ id: schema.positions.id, userId: schema.positions.userId, pool: schema.positions.pool, position: schema.positions.ourPosition, closedAt: schema.positions.closedAt })
      .from(schema.positions)
      .where(and(eq(schema.positions.state, "CLOSED"), eq(schema.positions.dryRun, false), eq(schema.positions.protocol, "dlmm"), gte(schema.positions.closedAt, since), lt(schema.positions.closedAt, settled)))
  ).filter((r) => r.position && !leftoverWarned.has(r.position));
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100);
    const infos = await builder.connection.getMultipleAccountsInfo(batch.map((r) => new PublicKey(r.position!)), "confirmed");
    for (const [k, info] of infos.entries()) {
      if (!info) continue;
      const r = batch[k]!;
      leftoverWarned.add(r.position!);
      log.warn({ position: r.id, account: r.position, lamports: info.lamports }, "closed position is still open on chain");
      await notify(r.userId, `⚠️ Kapandı olarak kaydedilen bir pozisyon zincirde hâlâ açık: ${r.position} (havuz ${r.pool.slice(0, 6)}…). İçinde rent (${(info.lamports / 1e9).toFixed(4)} SOL) ve claim edilmemiş fee'ler olabilir. Portfolio → Open Positions'ta "zincirde açık" olarak görünüyor; ⋮ → Zap out ile kapatabilirsin.`);
    }
  }
}
