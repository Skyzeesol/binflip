import { lotMultiplier, rankUniverse, rejectionSummary, SCOUT_RULES_V0, type ScoutRules, type UniversePool } from "./scout.js";
import type { ScoutBook } from "./scoutBook.js";

/** The universe: the same Meteora rankings the recorder samples (busiest + best fee/TVL), merged. */
const SORTS: Array<[string, number]> = [["volume_1h:desc", 5], ["fee_tvl_ratio_30m:desc", 3], ["fee_tvl_ratio_1h:desc", 2]];

/** 4 significant digits, recursively (the universe table is large: ~600 pools every 2 min). */
export const sig4 = (v: unknown): unknown =>
  typeof v === "number" ? (Number.isInteger(v) ? v : Number(v.toPrecision(4)))
  : Array.isArray(v) ? v.map(sig4)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sig4(x)]))
  : v;

export async function fetchUniverse(get: (url: string) => Promise<unknown>): Promise<UniversePool[]> {
  const out: UniversePool[] = [];
  const have = new Set<string>();
  for (const [sort, pages] of SORTS) {
    for (let page = 1; page <= pages; page++) {
      const j = (await get(`https://dlmm.datapi.meteora.ag/pools?page=${page}&page_size=100&sort_by=${sort}`)) as { data?: unknown[]; pools?: unknown[] } | unknown[];
      const rows = (Array.isArray(j) ? j : j.data ?? j.pools ?? []) as Array<Record<string, any>>;
      if (!rows.length) break;
      for (const p of rows) {
        if (have.has(p.address)) continue;
        have.add(p.address);
        out.push({ a: p.address, n: p.name, x: p.token_x?.address, y: p.token_y?.address, bs: p.pool_config?.bin_step, tvl: p.tvl, c: p.created_at, v: p.volume, f: p.fees, ftr: p.fee_tvl_ratio, mc: p.token_x?.market_cap });
      }
    }
  }
  return out;
}

/**
 * One scout decision: exits on the new snapshot, the ranked table (with every rejection reason),
 * then fill free slots from the top. Writes everything it decided and why.
 */
export async function scoutDecision(d: {
  book: ScoutBook;
  universe: UniversePool[];
  nowMs: number;
  activeOf: (pool: string) => Promise<number | undefined>;
  write: (kind: string, obj: Record<string, unknown>) => void;
  leaderPools?: () => string[]; // for later comparison only (not used to decide)
  /** Rule set (default v0) and the record file of this variant; the full table is written by one variant only. */
  rules?: ScoutRules;
  kind?: string;
  writeUniverse?: boolean;
  /** Extra fields for each open position's observation (the bin-level fee meter, MM_SCOUT_FEE=1). */
  obsExtra?: (id: string) => Record<string, unknown> | null;
}): Promise<void> {
  const kind = d.kind ?? "scout";
  const t = Math.floor(d.nowMs / 1000);
  const byPool = new Map(d.universe.map((p) => [p.a, p]));
  d.book.onUniverse(byPool, t);
  const rules = d.rules ?? SCOUT_RULES_V0;
  const cands = rankUniverse(d.universe, d.nowMs, { held: new Set(d.book.pools()), lastExitMs: d.book.lastExitMs }, rules);
  const chosen: Array<{ pool: string; rank?: number; score?: number; lotMult?: number; why: string }> = [];
  const skipped: Array<{ pool: string; why: string }> = [];
  for (const c of cands.filter((x) => x.eligible)) {
    if (d.book.free <= 0) break;
    const active = await d.activeOf(c.pool).catch(() => undefined);
    if (active === undefined) { skipped.push({ pool: c.pool, why: "active_bin_unreadable" }); continue; }
    const mult = lotMultiplier(rules, c.score);
    d.book.openAt(byPool.get(c.pool)!, active, t, { rank: c.rank, score: c.score, ...(rules.lotMult ? { lotMult: mult } : {}) });
    chosen.push({ pool: c.pool, rank: c.rank, score: c.score, ...(rules.lotMult ? { lotMult: mult } : {}), why: `rank ${c.rank}: fee/TVL 30m ${(c.ftr30m ?? 0).toFixed(3)}%, TVL ${Math.round(c.tvl ?? 0)} USD, volume 30m ${Math.round(c.vol30m ?? 0)} USD` });
  }
  // the full candidate table (every pool, eligible or not, with its raw windows): lets pools we did
  // NOT pick be compared later. One line per decision, its own file (larger than the decision log).
  if (d.writeUniverse !== false) d.write("scout-universe", {
    t,
    rows: cands.map((c) => {
      const u = byPool.get(c.pool)!;
      return [c.pool, u.n ?? null, u.bs ?? null, sig4(u.tvl ?? null), u.c ?? null, sig4(u.mc ?? null), sig4(u.v ?? null), sig4(u.f ?? null), sig4(u.ftr ?? null), c.eligible ? 1 : 0, c.reasons, c.score ?? null, c.rank ?? null];
    }),
    cols: ["pool", "name", "binStep", "tvl", "created", "mcap", "volume", "fees", "feeTvl", "eligible", "reasons", "score", "rank"],
  });
  // where the leader's current pools stand in THIS variant (comparison only)
  const byCand = new Map(cands.map((c) => [c.pool, c]));
  const leaderPools = d.leaderPools?.() ?? null;
  const leaderRanks = leaderPools?.map((p) => { const c = byCand.get(p); return c ? { pool: p, eligible: c.eligible, rank: c.rank ?? null, reasons: c.reasons } : { pool: p, inUniverse: false }; }) ?? null;
  d.write(kind, {
    kind: "decision", t, universe: d.universe.length, eligible: cands.filter((c) => c.eligible).length,
    rejected: rejectionSummary(cands), top: cands.slice(0, 15), chosen, skipped, held: d.book.pools(),
    leaderPools, leaderRanks,
  });
  // one observation per open virtual position per decision (2 min): the raw data for the offline fee estimate
  for (const p of d.book.open.values()) {
    const u = byPool.get(p.pool);
    d.write(kind, { kind: "obs", t, id: p.id, pool: p.pool, active: p.lastActive, range: p.range, x: p.x, y: p.y, moves: p.moves, inRangeSec: p.inRangeSec, ftr: u?.ftr ?? null, fees: u?.f ?? null, vol: u?.v ?? null, tvl: u?.tvl ?? null, inUniverse: !!u, ...(d.obsExtra?.(p.id) ?? {}) });
  }
}
