import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { Queue } from "bullmq";
import { PublicKey } from "@solana/web3.js";
import { NOTIFICATION_KINDS, QUEUES, SWAPBACK_MAX_ATTEMPTS, DlmmTxBuilder, createConnection, flipParamsFrom, TokenInfoClient, WSOL_MINT, type Config, type ManagementJob, type SwapBackJob, type TokenInfo, type WithdrawJob } from "@binflip/core";
import { schema, type Db } from "@binflip/db";
import bs58 from "bs58";
import { history, monthStats, positionMetrics, rangeVsPrice, summarize, type Group, accountTotals, chainSummary, rowLedger } from "./portfolioMath.js";
import { MeteoraData, closedPool, num } from "./meteora.js";
import { hardStopDeepEnough } from "./settings.js";

type Pos = typeof schema.positions.$inferSelect;

const RANGE_DAYS = { "7D": 7, MTD: -2, "1M": 30, "3M": 90, "1Y": 365, YTD: -1, ALL: 36500 } as const;
function since(r: keyof typeof RANGE_DAYS): Date {
  const now = new Date();
  if (r === "YTD") return new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  if (r === "MTD") return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return new Date(Date.now() - RANGE_DAYS[r] * 86_400_000);
}

const n = (v: string | null | undefined) => (v === null || v === undefined ? null : Number(v));

/**
 * LP Agent "Portfolio" + "Manage Positions" + account panel, for the agent wallet.
 * Actions on live positions are queued for the executor (which holds the key);
 * dry-run positions are updated here directly, since nothing touches the chain.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerPortfolio(app: FastifyInstance<any, any, any, any>, db: Db, config: Config) {
  let reader: DlmmTxBuilder | null = null;
  const chainBins = async (pool: string, position: string) => {
    reader ??= new DlmmTxBuilder(createConnection(config.SOLANA_RPC_URL), PublicKey.default);
    const [info, pb] = await Promise.all([reader.poolInfo(pool), reader.positionBins(pool, position)]);
    return { active: info.activeBinId, bins: pb.bins.filter((b) => b.x > 0 || b.y > 0) };
  };
  const tokens = new TokenInfoClient();
  const conn = { connection: { url: config.REDIS_URL } as never };
  const management = new Queue<ManagementJob>(QUEUES.MANAGEMENT, conn);
  const account = new Queue<WithdrawJob>(QUEUES.ACCOUNT, conn);
  const notifications = new Queue(QUEUES.NOTIFICATIONS, conn);
  const swapback = new Queue<SwapBackJob>(QUEUES.SWAPBACK, conn);

  async function tokenMap(mints: string[]): Promise<Map<string, TokenInfo>> {
    // One batched lookup (Jupiter, then DexScreener): hundreds of parallel
    // single lookups got rate limited and the rows fell back to the address.
    return tokens.getMany(mints);
  }

  const ledgerOf = rowLedger;

  function view(p: Pos, label: string | null, tok: Map<string, TokenInfo>, now = new Date()) {
    const invested = Number(p.depositedSol) / 1e9;
    const m = positionMetrics(
      {
        invested,
        value: n(p.currentValueSol),
        claimedFee: Number(p.claimedFeeSol),
        compoundedFee: Number(p.compoundedFeeSol),
        unclaimedFee: n(p.unclaimedFeeSol) ?? 0,
        withdrawn: n(p.withdrawnSol),
        openedAt: p.openedAt ?? p.createdAt,
        closedAt: p.closedAt,
        ledger: ledgerOf(p),
      },
      now,
    );
    const tokenMint = p.mintX === WSOL_MINT ? p.mintY : p.mintX;
    const t = tokenMint ? tok.get(tokenMint) : undefined;
    return {
      id: p.id,
      protocol: p.protocol,
      pool: p.pool,
      position: p.ourPosition,
      leaderPosition: p.leaderPosition,
      // Live row with no position of ours on chain (the copy was never opened / its account is unknown):
      // nothing to read, so value, fee, PnL and range stay empty. Shown as such instead of "—" everywhere.
      notOnChain: !p.dryRun && p.state !== "CLOSED" && !p.ourPosition,
      // Ours exists but the manager hasn't read it yet (first reads come within ~30 s of opening).
      unread: !p.dryRun && p.state !== "CLOSED" && !!p.ourPosition && p.currentValueSol === null,
      // Value/fee shown from Meteora's wallet data because the bot's own read is missing or late.
      chainFallback: fromMeteora.has(p),
      source: p.leaderId ? "auto" : "manual",
      leaderLabel: label,
      dryRun: p.dryRun,
      state: p.state,
      strategy: p.strategy,
      managementMode: p.managementMode,
      token: tokenMint ? { mint: tokenMint, symbol: t?.symbol ?? null, icon: t?.icon ?? null, holders: t?.holders ?? null } : null,
      value: n(p.currentValueSol),
      claimedFee: p.ledger ? p.ledger.fee / 1e9 : Number(p.claimedFeeSol),
      unclaimedFee: n(p.unclaimedFeeSol),
      ...m,
      range: rangeVsPrice(p.lowerBinId, p.upperBinId, p.activeBinId, p.binStep),
      bins: { lower: p.lowerBinId, upper: p.upperBinId, active: p.activeBinId, binStep: p.binStep },
      exits: { takeProfitPct: p.takeProfitBps === null ? null : p.takeProfitBps / 100, stopLossPct: p.stopLossBps === null ? null : p.stopLossBps / 100, trailingPct: p.trailingStopBps === null ? null : p.trailingStopBps / 100, slBouncePct: p.slBounceBps === null ? null : p.slBounceBps / 100, hardStopPct: p.hardStopBps === null ? null : p.hardStopBps / 100, oorAboveMinutes: p.oorAboveMinutes, slArmedLowPct: armedLowPct(p.exitState), oorAboveSince: oorSince(p.exitState) },
      autoReopen: autoReopenView(p.autoReopen),
      config: configView(p),
      flips: (p.simState as { flips?: number } | null)?.flips ?? null,
      openedAt: p.openedAt ?? p.createdAt,
      closedAt: p.closedAt,
      closeReason: p.closeReason,
    };
  }

  async function rows(userId: string, where: ReturnType<typeof and> | undefined, keepEmpty = false) {
    const all = await db
      .select({ p: schema.positions, label: schema.leaders.label })
      .from(schema.positions)
      .leftJoin(schema.leaders, eq(schema.leaders.id, schema.positions.leaderId))
      .where(and(eq(schema.positions.userId, userId), where))
      .orderBy(desc(schema.positions.createdAt));
    await fillMints(all.map(({ p }) => p));
    await fillUnread(all.map(({ p }) => p), userId).catch(() => undefined);
    // Closed without ever holding liquidity on chain (unfunded / failed open): not a position (LP Agent lists none).
    return keepEmpty ? all : all.filter(({ p }) => !(p.state === "CLOSED" && ledgerOf(p)?.in === 0));
  }

  /**
   * Token mints are written by the manager on its first read of a position. A position it never read (closed
   * quickly, or the manager was busy) had none, so the panel showed the pool address instead of the token.
   * Read them from the DLMM pool account (token_x_mint @88, token_y_mint @120) and save them once.
   */
  const poolMints = new Map<string, { mintX: string; mintY: string }>();
  async function fillMints(list: Pos[]) {
    const missing = [...new Set(list.filter((p) => p.protocol === "dlmm" && (!p.mintX || !p.mintY) && !poolMints.has(p.pool)).map((p) => p.pool))].slice(0, 100);
    if (missing.length) {
      try {
        const r = await rpc<{ value: Array<{ data: [string, string] } | null> }>("getMultipleAccounts", [missing, { encoding: "base64", dataSlice: { offset: 88, length: 64 }, commitment: "confirmed" }]);
        for (const [i, acc] of r.value.entries()) {
          if (!acc) continue;
          const b = Buffer.from(acc.data[0], "base64");
          if (b.length < 64) continue;
          const mints = { mintX: bs58.encode(b.subarray(0, 32)), mintY: bs58.encode(b.subarray(32, 64)) };
          poolMints.set(missing[i]!, mints);
          await db
            .update(schema.positions)
            .set(mints)
            .where(and(eq(schema.positions.pool, missing[i]!), sql`${schema.positions.mintX} is null`));
        }
      } catch {
        // Unreadable now: the list still shows the pool address, next request tries again.
      }
    }
    for (const p of list) {
      const m = poolMints.get(p.pool);
      if (m && (!p.mintX || !p.mintY)) Object.assign(p, m);
    }
  }

  /**
   * Open live DLMM positions the manager hasn't read (or not for 2+ min): value, fee and range came only from its
   * reads, so a stalled manager left them "—" while LP Agent showed numbers. Shown from the chain instead:
   * Meteora's wallet portfolio (value incl. unclaimed fees, fees; the same source LP Agent uses) and the pool's
   * active bin read from the pool account (active_id @76, bin_step @80). Display only, never written.
   */
  const fromMeteora = new WeakSet<Pos>();
  async function fillUnread(list: Pos[], userId: string) {
    if (config.mode !== "live") return;
    const stale = Date.now() - 2 * 60_000;
    const need = list.filter((p) => !p.dryRun && p.state !== "CLOSED" && p.protocol === "dlmm" && p.ourPosition && (p.currentValueSol === null || !p.lastManagedAt || p.lastManagedAt.getTime() < stale));
    if (!need.length) return;
    const [w] = await db.select().from(schema.agentWallets).where(eq(schema.agentWallets.userId, userId));
    const open = w ? ((await meteora.walletOpen(w.publicKey).catch(() => ({}))) as { pools?: Array<Record<string, unknown>> }) : {};
    const byPos = new Map<string, { value: number; fee: number }>();
    for (const pool of open.pools ?? []) {
      const ps = Array.isArray(pool.listPositions) ? (pool.listPositions as string[]) : [];
      // Meteora totals are per pool: only exact when the pool holds one position of ours.
      if (ps.length === 1) byPos.set(ps[0]!, { value: num(pool.balancesSol) + num(pool.unclaimedFeesSol), fee: num(pool.unclaimedFeesSol) });
    }
    const pools = [...new Set(need.map((p) => p.pool))].slice(0, 100);
    const active = new Map<string, { activeId: number; binStep: number }>();
    try {
      const r = await rpc<{ value: Array<{ data: [string, string] } | null> }>("getMultipleAccounts", [pools, { encoding: "base64", dataSlice: { offset: 76, length: 6 }, commitment: "confirmed" }]);
      for (const [i, acc] of r.value.entries()) {
        const b = acc ? Buffer.from(acc.data[0], "base64") : null;
        if (b && b.length >= 6) active.set(pools[i]!, { activeId: b.readInt32LE(0), binStep: b.readUInt16LE(4) });
      }
    } catch {
      /* range stays as the manager last saw it */
    }
    for (const p of need) {
      const m = byPos.get(p.ourPosition!);
      const a = active.get(p.pool);
      if (m) {
        p.currentValueSol = String(m.value);
        p.unclaimedFeeSol = String(m.fee);
        fromMeteora.add(p);
      }
      if (a) {
        p.activeBinId = a.activeId;
        p.binStep = a.binStep;
      }
    }
  }

  const Query = z.object({
    range: z.enum(["7D", "MTD", "1M", "3M", "1Y", "YTD", "ALL"]).default("1M"),
    group: z.enum(["day", "week", "month"]).default("day"),
    protocol: z.enum(["all", "dlmm", "damm_v2"]).default("all"),
  });

  const meteora = new MeteoraData();
  /** Closed DLMM results of the agent wallet straight from the chain (Meteora), all pages. */
  async function chainClosed(wallet: string) {
    const total = await meteora.walletTotal(wallet);
    const pools: ReturnType<typeof closedPool>[] = [];
    for (let page = 1; page <= 25; page++) {
      const r = (await meteora.walletClosed(wallet, page)) as { pools?: Array<Record<string, unknown>>; hasNext?: boolean };
      pools.push(...(r.pools ?? []).map((p) => closedPool(p)));
      if (!r.hasNext) break;
    }
    return { pools, pnlSol: num(total.totalPnlSol), closedPositions: num(total.totalClosedPositions) };
  }

  // ── Header metrics + profit history ────────────────────────────────────
  app.get("/v1/portfolio", async (req) => {
    const q = Query.parse(req.query);
    // Only the current mode's positions (dry-run copies never mix into live numbers).
    const modeFilter = eq(schema.positions.dryRun, config.mode !== "live");
    const all = await rows(req.userId!, q.protocol === "all" ? modeFilter : and(modeFilter, eq(schema.positions.protocol, q.protocol)));
    const now = new Date();
    const views = all.map(({ p }) => ({ p, m: view(p, null, new Map(), now) }));
    const closed = views.filter((v) => v.p.state === "CLOSED" && v.p.depositedSol > 0n);
    const open = views.filter((v) => v.p.state !== "CLOSED");
    const fees = views.reduce((s, v) => s + v.m.totalFee, 0);
    let summary = summarize(closed.map((v) => ({ invested: v.m.invested, pnl: v.m.pnl, firstAt: v.m.openedAt })), fees, now);
    let summarySource: "chain" | "records" = "records";
    // Live: closed DLMM results come from the chain (what really came in and out), like LP Agent; our records
    // can't know withdrawals made before they were tracked. DAMM V2 closes are added from our records.
    const [w] = config.mode === "live" && q.protocol !== "damm_v2" ? await db.select().from(schema.agentWallets).where(eq(schema.agentWallets.userId, req.userId!)) : [];
    if (w) {
      try {
        const c = await chainClosed(w.publicKey);
        const damm = q.protocol === "all" ? closed.filter((v) => v.p.protocol !== "dlmm").map((v) => ({ invested: v.m.invested, pnl: v.m.pnl, fee: v.m.totalFee })) : [];
        const openFees = open.reduce((s, v) => s + v.m.totalFee, 0);
        const first = all.reduce<Date | null>((m, { p }) => (p.openedAt && (!m || p.openedAt < m) ? p.openedAt : m), null);
        summary = chainSummary(c.pools, c, damm, openFees, first, now);
        summarySource = "chain";
      } catch {
        /* Meteora unreachable: fall back to our records */
      }
    }
    const from = since(q.range);
    const inRange = closed.filter((v) => v.p.closedAt && v.p.closedAt >= from);
    // Calendar month rows (all months, the calendar navigates freely): closes + confirmed flips.
    const flipRows = await db
      .select({ at: schema.txs.updatedAt })
      .from(schema.txs)
      .where(and(eq(schema.txs.userId, req.userId!), eq(schema.txs.kind, "flip"), eq(schema.txs.status, "confirmed"), eq(schema.txs.dryRun, config.mode !== "live")));
    const months = monthStats(
      closed.filter((v) => v.p.closedAt).map((v) => ({ at: v.p.closedAt!, pnl: v.m.pnl, fee: v.m.totalFee })),
      flipRows.map((r) => r.at),
    );
    return {
      summary,
      summarySource,
      openValue: open.reduce((s, v) => s + (v.m.value ?? 0), 0),
      openUnclaimed: open.reduce((s, v) => s + (v.m.unclaimedFee ?? 0), 0),
      history: {
        pnl: history(inRange.map((v) => ({ at: v.p.closedAt!, value: v.m.pnl })), q.group as Group),
        fee: history(inRange.map((v) => ({ at: v.p.closedAt!, value: v.m.totalFee })), q.group as Group),
      },
      // Calendar: one value per day over the range, PnL of positions closed that day.
      days: history(inRange.map((v) => ({ at: v.p.closedAt!, value: v.m.pnl })), "day"),
      feeDays: history(inRange.map((v) => ({ at: v.p.closedAt!, value: v.m.totalFee })), "day"),
      months,
      from,
    };
  });

  // ── Open / historical positions ────────────────────────────────────────
  const ListQuery = z.object({
    status: z.enum(["open", "closed"]).default("open"),
    protocol: z.enum(["all", "dlmm", "damm_v2"]).default("all"),
    source: z.enum(["all", "auto", "manual"]).default("all"),
    pool: z.string().optional(),
    minPnl: z.coerce.number().optional(),
    maxPnl: z.coerce.number().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200),
  });

  app.get("/v1/portfolio/positions", async (req) => {
    const q = ListQuery.parse(req.query);
    const conds = [q.status === "open" ? inArray(schema.positions.state, ["OPENING", "ACTIVE", "FLIPPING", "CLOSING", "HOLDING"]) : eq(schema.positions.state, "CLOSED")];
    if (q.protocol !== "all") conds.push(eq(schema.positions.protocol, q.protocol));
    if (q.pool) conds.push(eq(schema.positions.pool, q.pool));
    let list = await rows(req.userId!, and(...conds));
    if (q.source !== "all") list = list.filter(({ p }) => (q.source === "auto") === (p.leaderId !== null));
    if (q.status === "closed") list.sort((a, b) => (b.p.closedAt?.getTime() ?? 0) - (a.p.closedAt?.getTime() ?? 0));
    const tok = await tokenMap(list.flatMap(({ p }) => [p.mintX, p.mintY].filter((m): m is string => !!m && m !== WSOL_MINT)));
    let out = list.slice(0, q.limit).map(({ p, label }) => view(p, label, tok));
    if (q.minPnl !== undefined) out = out.filter((v) => v.pnl !== null && v.pnl >= q.minPnl!);
    if (q.maxPnl !== undefined) out = out.filter((v) => v.pnl !== null && v.pnl <= q.maxPnl!);
    // Recorded CLOSED but the account is still on chain (a close that didn't land, an interrupted bot open):
    // LP Agent lists these as open, so we do too, flagged, with Zap out (claim + close) as their only action.
    const lo = await leftovers(req.userId!).catch(() => [] as Leftover[]);
    const loIds = new Set(lo.map((l) => l.row.p.id));
    if (q.status === "closed") out = out.filter((v) => !loIds.has(v.id));
    else if ((q.protocol === "all" || q.protocol === "dlmm") && (q.source === "all" || q.source === "manual" || lo.some((l) => l.row.p.leaderId))) {
      const shown = lo.filter((l) => (!q.pool || l.row.p.pool === q.pool) && (q.source === "all" || (q.source === "auto") === (l.row.p.leaderId !== null)));
      const ltok = await tokenMap(shown.flatMap(({ row: { p } }) => [p.mintX, p.mintY].filter((m): m is string => !!m && m !== WSOL_MINT)));
      for (const t of ltok) tok.set(...t);
      out = [...out, ...shown.map(({ row: { p, label }, value, fee, closing }) => ({
        ...view(p, label, tok),
        // Its realized PnL is already in Historical (recorded close): here only what is still in the account.
        invested: 0,
        pnl: null,
        pnlPct: null,
        dpr: null,
        feePct: null,
        value,
        unclaimedFee: fee,
        totalFee: fee ?? 0,
        leftover: true,
        leftoverClosing: closing,
      }))];
      list = [...list, ...shown.map((l) => l.row)];
    }
    // Positions in the bot wallet that we have no record of yet (the user opened them, e.g. on Meteora): LP Agent
    // lists them at once. The manager adopts them after two scans ~2 min apart (or never, with Manage Manual
    // Position off), so until then they are shown from Meteora's wallet data, flagged, with no actions.
    if (q.status === "open" && (q.protocol === "all" || q.protocol === "dlmm") && q.source !== "auto") {
      const found = await discovered(req.userId!).catch(() => [] as Awaited<ReturnType<typeof discovered>>);
      const shown = found.filter((d) => !q.pool || d.p.pool === q.pool);
      const dtok = await tokenMap(shown.map((d) => (d.p.mintX === WSOL_MINT ? d.p.mintY : d.p.mintX)).filter((m): m is string => !!m));
      for (const t of dtok) tok.set(...t);
      out = [...out, ...shown.map((d) => ({ ...view(d.p, null, tok), invested: 0, pnl: null, pnlPct: null, dpr: null, feePct: null, discovered: d.managed ? ("adopting" as const) : ("unmanaged" as const) }))];
      list = [...list, ...shown.map((d) => ({ p: d.p, label: null }))];
    }
    const pools = [...new Map(list.map(({ p }) => [p.pool, { pool: p.pool, token: view(p, null, tok).token?.symbol ?? null }])).values()];
    return { positions: out, pools };
  });

  type Leftover = { row: { p: Pos; label: string | null }; value: number | null; fee: number | null; closing: boolean };
  /**
   * Live DLMM rows recorded CLOSED whose position account is still open on chain (Meteora's wallet portfolio,
   * the list LP Agent shows). Value/fees come from Meteora's per-pool totals when the pool holds only that position.
   */
  async function leftovers(userId: string): Promise<Leftover[]> {
    if (config.mode !== "live") return [];
    const [w] = await db.select().from(schema.agentWallets).where(eq(schema.agentWallets.userId, userId));
    if (!w) return [];
    const r = (await meteora.walletOpen(w.publicKey)) as { pools?: Array<Record<string, unknown>> };
    const onChain = new Map<string, { value: number | null; fee: number | null }>();
    for (const pool of r.pools ?? []) {
      const list = Array.isArray(pool.listPositions) ? (pool.listPositions as string[]) : [];
      const single = list.length === 1;
      for (const a of list) onChain.set(a, single ? { value: num(pool.balancesSol) + num(pool.unclaimedFeesSol), fee: num(pool.unclaimedFeesSol) } : { value: null, fee: null });
    }
    if (!onChain.size) return [];
    const found = await db
      .select({ p: schema.positions, label: schema.leaders.label })
      .from(schema.positions)
      .leftJoin(schema.leaders, eq(schema.leaders.id, schema.positions.leaderId))
      .where(and(eq(schema.positions.userId, userId), eq(schema.positions.state, "CLOSED"), eq(schema.positions.dryRun, false), eq(schema.positions.protocol, "dlmm"), inArray(schema.positions.ourPosition, [...onChain.keys()])));
    if (!found.length) return [];
    await fillMints(found.map(({ p }) => p));
    const pending = await db
      .select({ positionId: schema.txs.positionId })
      .from(schema.txs)
      .where(and(inArray(schema.txs.positionId, found.map(({ p }) => p.id)), eq(schema.txs.reason, "leftover_cleanup"), inArray(schema.txs.status, ["planned", "submitted"])));
    const closing = new Set(pending.map((t) => t.positionId));
    // One row per account (an address could in theory be on two rows): the newest.
    const byAddr = new Map<string, (typeof found)[number]>();
    for (const f of found.sort((a, b) => a.p.createdAt.getTime() - b.p.createdAt.getTime())) byAddr.set(f.p.ourPosition!, f);
    return [...byAddr.values()].map((row) => ({ row, ...onChain.get(row.p.ourPosition!)!, closing: closing.has(row.p.id) }));
  }

  /** Bot-wallet positions on chain (Meteora wallet portfolio) with no row of ours at all. Display only. */
  async function discovered(userId: string): Promise<Array<{ p: Pos; managed: boolean }>> {
    if (config.mode !== "live") return [];
    const [w] = await db.select().from(schema.agentWallets).where(eq(schema.agentWallets.userId, userId));
    if (!w) return [];
    const r = (await meteora.walletOpen(w.publicKey)) as { pools?: Array<Record<string, unknown>> };
    const seen: Array<{ pool: Record<string, unknown>; address: string; single: boolean }> = [];
    for (const pool of r.pools ?? []) {
      const ps = Array.isArray(pool.listPositions) ? (pool.listPositions as string[]) : [];
      for (const a of ps) seen.push({ pool, address: a, single: ps.length === 1 });
    }
    if (!seen.length) return [];
    const known = await db.select({ a: schema.positions.ourPosition }).from(schema.positions).where(and(eq(schema.positions.userId, userId), inArray(schema.positions.ourPosition, seen.map((x) => x.address))));
    const knownSet = new Set(known.map((k) => k.a));
    const fresh = seen.filter((x) => !knownSet.has(x.address));
    if (!fresh.length) return [];
    const [m] = await db.select({ enabled: schema.manualSettings.enabled }).from(schema.manualSettings).where(eq(schema.manualSettings.userId, userId));
    const managed = m ? m.enabled : true; // no settings row = on (the manager's default)
    const blank = Object.fromEntries(Object.keys(getTableColumns(schema.positions)).map((k) => [k, null])) as unknown as Pos;
    const now = new Date();
    return fresh.map(({ pool, address, single }) => {
      const at = num(pool.updatedAt) ? new Date(num(pool.updatedAt) * 1000) : now;
      const p: Pos = {
        ...blank,
        id: randomUUID(),
        userId,
        protocol: "dlmm",
        pool: String(pool.poolAddress),
        ourPosition: address,
        state: "ACTIVE",
        dryRun: false,
        managementMode: "mirror",
        origin: "manual",
        mintX: String(pool.tokenXMint ?? "") || null,
        mintY: String(pool.tokenYMint ?? "") || null,
        depositedSol: 0n,
        claimedFeeSol: "0",
        compoundedFeeSol: "0",
        withdrawnSol: "0",
        currentValueSol: single ? String(num(pool.balancesSol) + num(pool.unclaimedFeesSol)) : null,
        unclaimedFeeSol: single ? String(num(pool.unclaimedFeesSol)) : null,
        binStep: num(pool.binStep) || null,
        exitRulesSaved: false,
        createdAt: at,
        updatedAt: at,
      } as Pos;
      return { p, managed };
    });
  }

  // ── Position details: numbers, bins, history, logs ─────────────────────
  app.get("/v1/portfolio/positions/:id", async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    // keepEmpty: a leftover that never held liquidity (interrupted open) still has a detail page.
    const [r] = await rows(req.userId!, eq(schema.positions.id, id), true);
    if (!r) return reply.code(404).send({ error: "pozisyon bulunamadı" });
    const tok = await tokenMap([r.p.mintX, r.p.mintY].filter((m): m is string => !!m && m !== WSOL_MINT));
    const txs = await db.select().from(schema.txs).where(eq(schema.txs.positionId, id)).orderBy(asc(schema.txs.createdAt));
    const snaps = await db
      .select({ at: schema.pnlSnapshots.takenAt, value: schema.pnlSnapshots.valueSol })
      .from(schema.pnlSnapshots)
      .where(eq(schema.pnlSnapshots.positionId, id))
      .orderBy(asc(schema.pnlSnapshots.takenAt))
      .limit(2000);
    const sim = r.p.simState as { bins?: Array<{ id: number; x: number; y: number }>; activeId?: number } | null;
    let bins = (r.p.dryRun ? sim?.bins : r.p.chainBins) ?? [];
    let active = r.p.activeBinId ?? sim?.activeId ?? null;
    // Live open DLMM position the manager has not read yet (just adopted, or its turn is late): read the bins
    // from chain for the chart (display only, nothing is written).
    if (!r.p.dryRun && r.p.state !== "CLOSED" && r.p.protocol === "dlmm" && r.p.ourPosition && !bins.length) {
      const live = await chainBins(r.p.pool, r.p.ourPosition).catch(() => null);
      if (live) {
        bins = live.bins;
        active = live.active;
      }
    }
    const history = txs.filter((t) => t.status !== "skipped");
    return {
      position: view(r.p, r.label, tok),
      chart: {
        active,
        binStep: r.p.binStep ?? null,
        bins: bins.filter((b) => b.x > 0 || b.y > 0).map((b) => ({ id: b.id, x: b.x, y: b.y })),
      },
      value: snaps.map((s) => ({ at: s.at, value: Number(s.value) / 1e9 })),
      history: [
        // A position we did not open ourselves (opened from Meteora/Phantom with the bot wallet) has no open tx of
        // ours: show when it was taken into management instead of an empty list.
        ...(r.p.origin === "manual" && r.p.leaderId === null && !history.some((t) => t.kind === "open")
          ? [{ at: r.p.openedAt ?? r.p.createdAt, kind: "adopt", status: "confirmed", reason: "adopted_manual", signature: null, signatures: [] as string[], solDelta: null, feeLamports: null, dryRun: r.p.dryRun }]
          : []),
        ...history.map((t) => ({
          at: t.createdAt,
          kind: t.kind,
          status: t.status,
          reason: t.reason,
          signature: t.signature,
          signatures: ((t.plan as { signatures?: string[] } | null)?.signatures ?? (t.signature ? [t.signature] : [])) as string[],
          solDelta: t.solDelta === null ? null : Number(t.solDelta) / 1e9,
          feeLamports: t.feeLamports === null ? null : Number(t.feeLamports),
          dryRun: t.dryRun,
        })),
      ],
      logs: txs.map((t) => ({ at: t.updatedAt ?? t.createdAt, kind: t.kind, status: t.status, reason: t.reason, error: t.error })),
    };
  });

  // ── Manage Positions: zap out, decrease, claim, compound ───────────────
  const Action = z.object({
    kind: z.enum(["close", "decrease", "claim", "compound"]),
    pct: z.number().min(1).max(100).optional(),
    swapToSol: z.boolean().default(true),
  });

  app.post("/v1/portfolio/positions/:id/action", async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const a = Action.parse(req.body);
    const [pos] = await db.select().from(schema.positions).where(and(eq(schema.positions.id, id), eq(schema.positions.userId, req.userId!)));
    if (!pos) return reply.code(404).send({ error: "pozisyon bulunamadı" });
    if (pos.state === "CLOSED") {
      // A leftover (closed in our records, still open on chain): only Zap out = claim fees + close, run by the executor.
      const lo = await leftovers(req.userId!).catch(() => null);
      if (!lo) return reply.code(503).send({ error: "zincir verisi okunamadı, biraz sonra tekrar dene" });
      if (!lo.some((l) => l.row.p.id === pos.id)) return reply.code(409).send({ error: "pozisyon açık değil" });
      if (a.kind !== "close") return reply.code(409).send({ error: "bu pozisyon kayıtta kapalı, zincirde açık kalmış: sadece Zap out ile kapatılabilir" });
      const key = `leftover_${pos.ourPosition}`;
      let [t] = await db
        .insert(schema.txs)
        .values({ userId: pos.userId, positionId: pos.id, idempotencyKey: key, kind: "close", status: "planned", reason: "leftover_cleanup", dryRun: false })
        .onConflictDoNothing()
        .returning({ id: schema.txs.id });
      if (!t) {
        // Asked before: retry one that failed or was skipped; one in flight is left alone.
        [t] = await db
          .update(schema.txs)
          .set({ status: "planned", error: null, updatedAt: new Date() })
          .where(and(eq(schema.txs.userId, pos.userId), eq(schema.txs.idempotencyKey, key), inArray(schema.txs.status, ["failed", "skipped"])))
          .returning({ id: schema.txs.id });
        if (!t) return { ok: true, queued: true, alreadyRequested: true };
      }
      await management.add("manage", { positionId: pos.id, kind: "close", reason: "leftover_cleanup", activeId: 0 }, { jobId: `leftover_${t.id}_${randomUUID().slice(0, 8)}`, attempts: 1, removeOnComplete: { age: 86_400 } });
      return { ok: true, queued: true };
    }
    if (pos.state !== "ACTIVE") return reply.code(409).send({ error: "pozisyon açık değil" });
    if (a.kind === "compound" && pos.protocol !== "dlmm") return reply.code(400).send({ error: "compound sadece DLMM'de" });
    const bps = a.kind === "decrease" ? Math.round((a.pct ?? 100) * 100) : 10_000;
    const kind: ManagementJob["kind"] = a.kind === "decrease" && bps >= 10_000 ? "close" : a.kind;
    const requestId = randomUUID();
    const key = `manual_${pos.id}_${kind}_${requestId.slice(0, 8)}`;

    if (pos.dryRun) {
      await applyDryRun(pos, kind, bps, a.swapToSol, key);
      return { ok: true, dryRun: true };
    }
    await management.add("manage", { positionId: pos.id, kind, reason: "manual", activeId: pos.activeBinId ?? 0, manual: true, bps, swapToSol: a.swapToSol }, { jobId: key, attempts: 1, removeOnComplete: { age: 86_400 } });
    return { ok: true, queued: true };
  });

  async function applyDryRun(pos: Pos, kind: ManagementJob["kind"], bps: number, swapToSol: boolean, key: string) {
    const txKind = kind === "decrease" ? "remove" : kind === "claim" ? "claim" : kind === "compound" ? "compound" : "close";
    await db.insert(schema.txs).values({ userId: pos.userId, positionId: pos.id, idempotencyKey: key, kind: txKind, status: "planned", reason: "manual", dryRun: true, plan: { bps, swapToSol } as never }).onConflictDoNothing();
    const value = n(pos.currentValueSol);
    if (kind === "close") {
      await db.update(schema.positions).set({ state: "CLOSED", closedAt: new Date(), closeReason: "manual" }).where(eq(schema.positions.id, pos.id));
    } else if (kind === "decrease") {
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
    const what = kind === "close" ? "kapatma (SOL'e)" : kind === "decrease" ? `%${bps / 100} azaltma` : kind === "claim" ? "fee claim" : "compound";
    await notifications.add("notify", { userId: pos.userId, text: `[DENEME] Panelden ${what} istendi → yapardım.` }, { removeOnComplete: 1000 });
  }

  // ── Take profit / stop loss on one position ────────────────────────────
  const Exits = z.object({
    takeProfitPct: z.number().min(0.1).max(10_000).nullable(),
    stopLossPct: z.number().min(0.1).max(100).nullable(),
    trailingPct: z.number().min(0.1).max(100).nullable(),
    // Optional so older clients (and Telegram) that only send TP/SL/trailing keep the rest as is.
    slBouncePct: z.number().min(0).max(100).nullable().optional(),
    hardStopPct: z.number().min(0).max(100).nullable().optional(),
    oorAboveMinutes: z.number().int().min(0).max(10_080).nullable().optional(),
    /** Remaining AUTO reopens; 0 turns it off. Only changes a position that was opened with AUTO. */
    autoReopenLeft: z.number().int().min(0).max(50).optional(),
  });
  app.put("/v1/portfolio/positions/:id/exits", async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const e = Exits.parse(req.body);
    if (!hardStopDeepEnough(e)) return reply.code(400).send({ error: "Hard stop, stop loss'tan daha derin (ya da eşit) olmalı" });
    const toBps = (v: number | null) => (v === null || v <= 0 ? null : Math.round(v * 100));
    const res = await db
      .update(schema.positions)
      .set({
        takeProfitBps: toBps(e.takeProfitPct),
        stopLossBps: toBps(e.stopLossPct),
        trailingStopBps: toBps(e.trailingPct),
        ...(e.slBouncePct !== undefined ? { slBounceBps: toBps(e.slBouncePct) } : {}),
        ...(e.hardStopPct !== undefined ? { hardStopBps: toBps(e.hardStopPct) } : {}),
        ...(e.oorAboveMinutes !== undefined ? { oorAboveMinutes: e.oorAboveMinutes && e.oorAboveMinutes > 0 ? e.oorAboveMinutes : null } : {}),
        exitRulesSaved: true,
      })
      .where(and(eq(schema.positions.id, id), eq(schema.positions.userId, req.userId!)))
      .returning({ id: schema.positions.id });
    if (!res.length) return reply.code(404).send({ error: "pozisyon bulunamadı" });
    if (e.autoReopenLeft !== undefined) {
      // jsonb_set keeps the stored open request; a position never opened with AUTO stays without it.
      await db
        .update(schema.positions)
        .set({ autoReopen: sql`case when ${schema.positions.autoReopen} is null then null else jsonb_set(${schema.positions.autoReopen}, '{left}', to_jsonb(${e.autoReopenLeft}::int)) end` })
        .where(and(eq(schema.positions.id, id), eq(schema.positions.userId, req.userId!)));
    }
    return { ok: true };
  });

  /**
   * Per-position automation (the "Configure" cards): management mode, flip/reshape, auto-compound, auto-rebalance.
   * Only positions that are not copies (panel, Telegram, adopted own positions); copies follow their leader's
   * settings. Unknown managementParams keys are kept.
   */
  const Config = z.object({
    mode: z.enum(["mirror", "staged_flip", "bottom_flip", "precision_hybrid"]),
    flipThresholdPct: z.number().min(1).max(90),
    sellStyle: z.enum(["above_price", "ladder", "stack_to_entry", "stretch_past_entry"]),
    reshapeBins: z.number().int().min(1).max(51),
    compoundMinutes: z.number().int().min(5).max(10_080).nullable(),
    accumulateFees: z.boolean().default(false),
    arMode: z.enum(["off", "up", "down", "both"]),
    arBufferBins: z.number().int().min(0).max(100),
    arCooldownMinutes: z.number().min(0).max(1440),
    arShape: z.enum(["spot", "curve", "bid_ask"]),
  });
  app.put("/v1/portfolio/positions/:id/config", async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const c = Config.parse(req.body);
    const [pos] = await db.select().from(schema.positions).where(and(eq(schema.positions.id, id), eq(schema.positions.userId, req.userId!)));
    if (!pos) return reply.code(404).send({ error: "pozisyon bulunamadı" });
    if (pos.leaderId) return reply.code(400).send({ error: "kopya pozisyonlar kopyalanan cüzdanın ayarlarını kullanır (Copy LP → Edit)" });
    if (pos.protocol !== "dlmm") return reply.code(400).send({ error: "yönetim ayarları sadece DLMM pozisyonlarında" });
    await db
      .update(schema.positions)
      .set({
        managementMode: c.mode,
        managementParams: { ...((pos.managementParams as Record<string, unknown> | null) ?? {}), ...configParams(c) },
        compoundMinutes: c.compoundMinutes,
        // compound = AC, sell = AA (claim + sell to SOL in the wallet), hold = neither.
        feeMode: c.compoundMinutes ? (c.accumulateFees ? "sell" : "compound") : "hold",
        // An adopted position that followed Settings → Manage Manual Position now has its own rules.
        origin: pos.origin ?? "manual",
      })
      .where(eq(schema.positions.id, id));
    return { ok: true };
  });

  // ── Preferences (Settings → Genel / Bildirimler) ───────────────────────
  const Prefs = z.object({
    notify: z.record(z.string(), z.boolean()).optional(),
    autoTpSl: z.object({ enabled: z.boolean(), takeProfitPct: z.number().min(0.1).max(10_000), stopLossPct: z.number().min(0.1).max(100) }).optional(),
    /** Met Flipper: tokens with a transfer tax are refused for new opens unless this is on. */
    allowTransferTax: z.boolean().optional(),
  });
  app.get("/v1/prefs", async (req) => {
    const [u] = await db.select({ prefs: schema.users.prefs }).from(schema.users).where(eq(schema.users.id, req.userId!));
    const p = (u?.prefs ?? {}) as z.infer<typeof Prefs>;
    return { notify: { ...Object.fromEntries(NOTIFICATION_KINDS.map((k) => [k, true])), ...(p.notify ?? {}) }, autoTpSl: p.autoTpSl ?? { enabled: false, takeProfitPct: 10, stopLossPct: 10 }, allowTransferTax: p.allowTransferTax ?? false };
  });
  app.put("/v1/prefs", async (req) => {
    const body = Prefs.parse(req.body);
    const [u] = await db.select({ prefs: schema.users.prefs }).from(schema.users).where(eq(schema.users.id, req.userId!));
    await db.update(schema.users).set({ prefs: { ...((u?.prefs ?? {}) as object), ...body } as never }).where(eq(schema.users.id, req.userId!));
    return { ok: true };
  });

  // ── Account panel: agent wallet balances, withdraw to the main wallet ──
  async function rpc<T>(method: string, params: unknown[]): Promise<T> {
    const res = await fetch(config.SOLANA_RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json()) as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
    return body.result as T;
  }

  let solPrice: { at: number; usd: number | null } = { at: 0, usd: null };
  async function solUsd(): Promise<number | null> {
    if (Date.now() - solPrice.at < 60_000) return solPrice.usd;
    try {
      solPrice = { at: Date.now(), usd: (await tokens.get(WSOL_MINT)).usdPrice };
    } catch {
      solPrice = { at: Date.now(), usd: solPrice.usd };
    }
    return solPrice.usd;
  }

  app.get("/v1/prices/sol", async () => ({ usd: await solUsd() }));

  /** Value (SOL) of every open DLMM position the wallet holds, unclaimed fees included, from Meteora's wallet data. */
  async function chainOpenDlmm(wallet: string): Promise<number> {
    const r = (await meteora.walletOpen(wallet)) as { total?: { balancesSol?: unknown; unclaimedFeesSol?: unknown }; pools?: Array<Record<string, unknown>> };
    const pools = r.pools ?? [];
    const value = r.total ? num(r.total.balancesSol) + num(r.total.unclaimedFeesSol) : pools.reduce((s, p) => s + num(p.balancesSol) + num(p.unclaimedFeesSol), 0);
    // LP Agent counts the position accounts' rent (refunded on close) in the net worth; Meteora's balances don't.
    const addrs = pools.flatMap((p) => (Array.isArray(p.listPositions) ? (p.listPositions as string[]) : []));
    let rent = 0;
    for (let i = 0; i < addrs.length; i += 100) {
      const res = await rpc<{ value: Array<{ lamports: number } | null> }>("getMultipleAccounts", [addrs.slice(i, i + 100), { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" }]).catch(() => null);
      rent += (res?.value ?? []).reduce((s, a) => s + (a?.lamports ?? 0), 0) / 1e9;
    }
    return value + rent;
  }

  // Last complete total per user, shown (with its time) when the wallet can't be read.
  const lastGood = new Map<string, { netWorth: number; at: string }>();
  app.get("/v1/account", async (req) => {
    const [w] = await db.select().from(schema.agentWallets).where(eq(schema.agentWallets.userId, req.userId!));
    const open = await db.select().from(schema.positions).where(and(eq(schema.positions.userId, req.userId!), inArray(schema.positions.state, ["OPENING", "ACTIVE", "FLIPPING", "CLOSING", "HOLDING"])));
    let positions = open.map((p) => ({ value: n(p.currentValueSol), dryRun: p.dryRun }));
    // Open DLMM positions are valued from the chain (Meteora's wallet portfolio, the source LP Agent uses), so
    // positions the bot has no row for yet (opened by hand, not adopted yet) and stale rows don't skew the total.
    // DAMM V2 and dry-run rows still come from our records. If Meteora can't be read, our records are used.
    let positionsSource: "chain" | "records" = "records";
    if (w) {
      const chain = await chainOpenDlmm(w.publicKey).catch(() => null);
      if (chain !== null) {
        positions = [...open.filter((p) => p.dryRun || p.protocol !== "dlmm").map((p) => ({ value: n(p.currentValueSol), dryRun: p.dryRun })), { value: chain, dryRun: false }];
        positionsSource = "chain";
      }
    }
    const usd = await solUsd();
    const { positionsValue, dryRunValue } = accountTotals({ sol: null, tokensValue: 0, positions });
    const base = { wallet: w?.publicKey ?? null, mainWallet: config.SWEEP_TO_ADDRESS ?? null, solUsd: usd, positionsValue, positionsSource, dryRunValue, mode: config.mode };
    if (!w) return { ...base, sol: null, tokens: [], tokensValue: 0, netWorth: null, complete: false, error: "Bot cüzdanı yok" };
    try {
      const bal = await rpc<{ value: number }>("getBalance", [w.publicKey, { commitment: "confirmed" }]);
      const accounts = (
        await Promise.all(
          ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"].map((programId) =>
            rpc<{ value: Array<{ account: { data: { parsed: { info: { mint: string; tokenAmount: { uiAmount: number; amount: string } } } } } }> }>("getTokenAccountsByOwner", [
              w.publicKey,
              { programId },
              { encoding: "jsonParsed", commitment: "confirmed" },
            ]),
          ),
        )
      ).flatMap((r) => r.value);
      const held = accounts.map((a) => a.account.data.parsed.info).filter((i) => i.tokenAmount.uiAmount > 0);
      const tok = await tokenMap(held.map((h) => h.mint));
      const list = held.map((h) => {
        const t = tok.get(h.mint);
        const valueUsd = t?.usdPrice ? t.usdPrice * h.tokenAmount.uiAmount : null;
        return { mint: h.mint, symbol: t?.symbol ?? null, icon: t?.icon ?? null, amount: h.tokenAmount.uiAmount, valueSol: valueUsd !== null && usd ? valueUsd / usd : null };
      });
      const sol = bal.value / 1e9;
      const tokensValue = list.reduce((s, t) => s + (t.valueSol ?? 0), 0);
      // LP Agent: Total Net Worth = tokens held + open (live) positions + unclaimed fees (+ rent, inside position value).
      const t = accountTotals({ sol, tokensValue, positions });
      const at = new Date().toISOString();
      lastGood.set(req.userId!, { netWorth: t.netWorth!, at });
      const emptyAccounts = accounts.length - held.length;
      return { ...base, sol, tokens: list, tokensValue, netWorth: t.netWorth, complete: true, at, emptyAccounts, claimableSol: emptyAccounts * 0.00203928 };
    } catch (err) {
      // Never present positions alone as the net worth: say the balance is missing, offer the last complete one.
      return { ...base, sol: null, tokens: [], tokensValue: 0, netWorth: null, complete: false, lastGood: lastGood.get(req.userId!) ?? null, error: (err as Error).message };
    }
  });

  app.post("/v1/account/withdraw", async (req, reply) => {
    const body = z.object({ amountSol: z.union([z.number().positive(), z.literal("max")]) }).parse(req.body);
    if (config.mode !== "live" && !(await liveWallet(req.userId!))) return reply.code(400).send({ error: "deneme modunda bot cüzdanı yok" });
    if (!config.SWEEP_TO_ADDRESS) return reply.code(400).send({ error: "sunucuda ana cüzdan adresi (SWEEP_TO_ADDRESS) yok" });
    const requestId = randomUUID();
    const lamports = body.amountSol === "max" ? "max" : String(Math.round(body.amountSol * 1e9));
    await account.add("withdraw", { userId: req.userId!, lamports, requestId }, { jobId: `withdraw_${requestId}`, attempts: 1, removeOnComplete: { age: 86_400 } });
    return { ok: true, to: config.SWEEP_TO_ADDRESS };
  });

  /**
   * Sell a token left in the agent wallet to SOL (all of it): same swap-back queue as exits (Jupiter, then the
   * DLMM pool we last LP'd in with this token), retried until sold. The executor holds the key.
   */
  app.post("/v1/account/tokens/sell", async (req, reply) => {
    const { mint } = z.object({ mint: z.string().min(32).max(44) }).parse(req.body);
    if (mint === WSOL_MINT) return reply.code(400).send({ error: "SOL satılmaz" });
    if (config.mode !== "live") return reply.code(400).send({ error: "deneme modunda bot cüzdanı yok" });
    const w = await liveWallet(req.userId!);
    if (!w) return reply.code(400).send({ error: "bot cüzdanı yok" });
    const open = await db
      .select({ id: schema.txs.id })
      .from(schema.txs)
      .where(and(eq(schema.txs.userId, req.userId!), eq(schema.txs.kind, "swap"), inArray(schema.txs.status, ["planned", "submitted"]), sql`${schema.txs.plan}->>'mint' = ${mint}`))
      .limit(1);
    if (open.length) return reply.code(409).send({ error: "bu token için satış zaten sürüyor" });
    const [pos] = await db
      .select({ pool: schema.positions.pool })
      .from(schema.positions)
      .where(and(eq(schema.positions.userId, req.userId!), eq(schema.positions.protocol, "dlmm"), eq(schema.positions.dryRun, false), sql`(${schema.positions.mintX} = ${mint} or ${schema.positions.mintY} = ${mint})`))
      .orderBy(desc(schema.positions.createdAt))
      .limit(1);
    const key = `sell_${randomUUID()}`;
    // Upper bound only: the executor sells min(amount, wallet balance), i.e. everything in the wallet.
    const amount = (2n ** 64n - 1n).toString();
    const [row] = await db
      .insert(schema.txs)
      .values({ userId: req.userId!, positionId: null, idempotencyKey: `swap_${key}`, kind: "swap", status: "planned", reason: "manual_token_sell", dryRun: false, plan: { mint, pool: pos?.pool ?? "" } as never })
      .returning({ id: schema.txs.id });
    const info = await tokens.get(mint).catch(() => null);
    await swapback.add(
      "swapback",
      { userId: req.userId!, key, leaderEventId: null, positionId: null, txId: row!.id, mint, pool: pos?.pool ?? "", amount, label: info?.symbol ?? mint.slice(0, 6) },
      { jobId: `swap_${key}`, attempts: SWAPBACK_MAX_ATTEMPTS, backoff: { type: "custom" }, removeOnComplete: { age: 7 * 86_400 } },
    );
    return { ok: true };
  });

  /** LP Agent "Claim SOL": close empty token accounts of the agent wallet and get their rent back. */
  app.post("/v1/account/claim-sol", async (req, reply) => {
    if (config.mode !== "live" && !(await liveWallet(req.userId!))) return reply.code(400).send({ error: "deneme modunda bot cüzdanı yok" });
    const requestId = randomUUID();
    await account.add("claim_sol", { kind: "claim_sol", userId: req.userId!, lamports: "0", requestId }, { jobId: `claimsol_${requestId}`, attempts: 1, removeOnComplete: { age: 86_400 } });
    return { ok: true };
  });

  async function liveWallet(userId: string) {
    const [w] = await db.select().from(schema.agentWallets).where(eq(schema.agentWallets.userId, userId));
    return w ?? null;
  }
}

/** Stop after bounce armed: the lowest PnL (%) since it armed; null = not armed. */
function armedLowPct(v: unknown): number | null {
  const low = (v as { armedLowBps?: unknown } | null)?.armedLowBps;
  return typeof low === "number" ? low / 100 : null;
}

/** Since when the price has been above the range (ISO), for the out-of-range countdown. */
function oorSince(v: unknown): string | null {
  const t = (v as { oorAboveSince?: unknown } | null)?.oorAboveSince;
  return typeof t === "number" ? new Date(t).toISOString() : null;
}

/** AUTO reopen as the panel shows it: null = this position was not opened with AUTO. */
function autoReopenView(v: unknown): { left: number; sizing: string } | null {
  const a = v as { left?: unknown; sizing?: unknown } | null;
  return a && typeof a.left === "number" ? { left: a.left, sizing: a.sizing === "dynamic" ? "dynamic" : "fixed" } : null;
}

/** UI units → management_params keys (flip, reshape, sell style, auto-rebalance). */
export function configParams(c: { flipThresholdPct: number; sellStyle: string; reshapeBins: number; arMode: string; arBufferBins: number; arCooldownMinutes: number; arShape: string }) {
  return {
    flipThresholdBps: Math.round(c.flipThresholdPct * 100),
    sellStyle: c.sellStyle,
    reshapeBins: c.reshapeBins,
    arMode: c.arMode,
    arBufferBins: c.arBufferBins,
    arCooldownMinutes: c.arCooldownMinutes,
    arShape: c.arShape,
  };
}

/** management_params → UI units (same shape as the PUT body). */
export function configView(p: { managementMode: string; managementParams: unknown; compoundMinutes: number | null; feeMode: string | null; leaderId: string | null; protocol: string }) {
  const f = flipParamsFrom(p.managementParams as Record<string, unknown> | null);
  return {
    editable: !p.leaderId && p.protocol === "dlmm",
    mode: p.managementMode,
    flipThresholdPct: f.thresholdBps / 100,
    sellStyle: f.sellStyle,
    reshapeBins: f.reshapeBins,
    compoundMinutes: p.feeMode === "hold" ? null : p.compoundMinutes,
    accumulateFees: p.feeMode === "sell",
    arMode: f.ar.mode,
    arBufferBins: f.ar.bufferBins,
    arCooldownMinutes: f.ar.cooldownMinutes,
    arShape: f.ar.shape,
  };
}
