/**
 * Independent pool selection (no leader signal). Pure: a universe snapshot goes in, a ranked
 * candidate table with the reason for every rejection comes out.
 *
 * v0 rules, fixed BEFORE any forward test (changing them starts a new test period):
 *  eligibility: SOL is Y; bin step in SCOUT_BIN_STEPS (the leader's pools, train period); TVL and
 *    30-min volume within bounds; pool age at least MIN_AGE_H; not blacklisted; not held; not
 *    re-entered within REENTRY_COOLDOWN after we left it.
 *  score: mean of the pool's percentile among eligible pools on 30-min fee/TVL and 30-min volume
 *    (H4: the leader's picks sit near the top on both).
 */
export const WSOL = "So11111111111111111111111111111111111111112";

export interface UniversePool {
  a: string; // address
  n?: string; // name
  x?: string;
  y?: string;
  bs?: number; // bin step
  tvl?: number; // USD
  c?: number; // created (ms)
  v?: Record<string, number>; // volume by window (USD)
  f?: Record<string, number>; // fees by window (USD)
  ftr?: Record<string, number>; // fee / TVL by window
  mc?: number;
}

export interface ScoutRules {
  binSteps: number[];
  minTvlUsd: number;
  maxTvlUsd: number;
  /** null = no minimum (the 30-min volume must still be known: it is a ranking input) */
  minVol30mUsd: number | null;
  /** null = no age rule at all */
  minAgeH: number | null;
  reentryCooldownSec: number;
  /**
   * Entry size by score (virtual only): the first step whose minScore the candidate's score reaches
   * sets the lot multiple; none = 1 lot. Absent = always 1 lot (v0, v1, v2).
   */
  lotMult?: Array<{ minScore: number; mult: number }>;
}

export const SCOUT_RULES_V0: ScoutRules = {
  binSteps: [10, 15, 20, 25, 50, 80, 100, 125, 200, 250],
  minTvlUsd: 3_000,
  maxTvlUsd: 2_000_000,
  minVol30mUsd: 3_000,
  minAgeH: 1,
  reentryCooldownSec: 30 * 60,
};

/**
 * v1 (decision 30 Nov): v0 without its two hard minimums, 30-min volume >= $3,000 and age >= 1 h.
 * On the leader's archive (60 s buffer, 45 test opens) they missed 21 and 7 of his real opens; the
 * age rule removed only 0.5 % of the other pools. Volume still ranks (with fee/TVL); TVL >= $3,000
 * and every other rule stay as in v0. Run side by side with v0 on the same snapshots.
 */
export const SCOUT_RULES_V1: ScoutRules = { ...SCOUT_RULES_V0, minVol30mUsd: null, minAgeH: null };

/**
 * v2 (research 10 Dec, not in the forward test unless MM_SCOUT_V2=1): v1 without the 30-min
 * re-entry block. İlginç re-enters a token it just left often (BviQ: 42 % of 1,844 re-entries
 * within 30 min of its close, 88 % in the same pool), and on the archive (549 positions) quick
 * re-entries did no worse than first entries (≤ 5 min: +0.84 % mean vs first: −1.15 %).
 */
export const SCOUT_RULES_V2: ScoutRules = { ...SCOUT_RULES_V1, reentryCooldownSec: 0 };

/**
 * v1x (research 10 Dec, MM_SCOUT_V1X=1, virtual only): v1's selection unchanged, but the entry lot
 * grows with the score: 3 lots at score >= 0.98, 2 lots at >= 0.95, else 1. Why: on the leader's
 * archive (BviQ, 1,332 closed episodes) the profit came from episodes where he committed 2+ lots,
 * most of the largest within the first minutes on a hot pool (scale_trigger.py); a fixed lot made
 * ~0 % per lot. Thresholds fixed before any v1x result: the past scout picks scored 0.73–1.0, so
 * about a third of the picks get a bigger lot. Same pools and moments as v1, so the difference
 * between the two is the sizing alone.
 */
export const SCOUT_RULES_V1X: ScoutRules = { ...SCOUT_RULES_V1, lotMult: [{ minScore: 0.98, mult: 3 }, { minScore: 0.95, mult: 2 }] };

export function lotMultiplier(rules: ScoutRules, score: number | undefined): number {
  if (!rules.lotMult || score === undefined) return 1;
  for (const s of [...rules.lotMult].sort((a, b) => b.minScore - a.minScore)) if (score >= s.minScore) return s.mult;
  return 1;
}

export interface Candidate {
  pool: string;
  name?: string;
  binStep?: number;
  tvl?: number;
  vol30m?: number;
  ftr30m?: number;
  ageH?: number;
  eligible: boolean;
  reasons: string[]; // why rejected (empty if eligible)
  score?: number; // 0..1, eligible only
  rank?: number; // 1 = best, eligible only
}

export function rankUniverse(
  pools: UniversePool[],
  nowMs: number,
  ctx: { held: Set<string>; lastExitMs: Map<string, number>; blacklist?: Set<string> },
  rules: ScoutRules = SCOUT_RULES_V0,
): Candidate[] {
  const out: Candidate[] = pools.map((p) => {
    const vol30m = p.v?.["30m"], ftr30m = p.ftr?.["30m"], ageH = p.c ? (nowMs - p.c) / 3.6e6 : undefined;
    const reasons: string[] = [];
    if (p.y !== WSOL) reasons.push("sol_not_y");
    if (p.bs === undefined || !rules.binSteps.includes(p.bs)) reasons.push(`bin_step_${p.bs ?? "?"}`);
    if (p.tvl === undefined || p.tvl < rules.minTvlUsd) reasons.push("tvl_low");
    else if (p.tvl > rules.maxTvlUsd) reasons.push("tvl_high");
    if (vol30m === undefined || (rules.minVol30mUsd !== null && vol30m < rules.minVol30mUsd)) reasons.push("volume_low");
    if (ftr30m === undefined || !(ftr30m > 0)) reasons.push("no_fee_rate");
    if (rules.minAgeH !== null && (ageH === undefined || ageH < rules.minAgeH)) reasons.push("too_new");
    if (ctx.blacklist?.has(p.a) || (p.x && ctx.blacklist?.has(p.x))) reasons.push("blacklisted");
    if (ctx.held.has(p.a)) reasons.push("already_held");
    const left = ctx.lastExitMs.get(p.a);
    if (left !== undefined && nowMs - left < rules.reentryCooldownSec * 1000) reasons.push("reentry_cooldown");
    return { pool: p.a, name: p.n, binStep: p.bs, tvl: p.tvl, vol30m, ftr30m, ageH: ageH === undefined ? undefined : +ageH.toFixed(1), eligible: reasons.length === 0, reasons };
  });
  const el = out.filter((c) => c.eligible);
  const pct = (vals: number[], v: number) => (vals.length > 1 ? vals.filter((x) => x < v).length / (vals.length - 1) : 1);
  const ftrs = el.map((c) => c.ftr30m!), vols = el.map((c) => c.vol30m!);
  for (const c of el) c.score = +((pct(ftrs, c.ftr30m!) + pct(vols, c.vol30m!)) / 2).toFixed(4);
  el.sort((a, b) => b.score! - a.score! || b.ftr30m! - a.ftr30m!).forEach((c, i) => (c.rank = i + 1));
  return out.sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9));
}

/** Rejection counts by reason (for the decision record: how the universe was narrowed). */
export function rejectionSummary(cands: Candidate[]): Record<string, number> {
  const m: Record<string, number> = {};
  for (const c of cands) for (const r of c.reasons) m[r] = (m[r] ?? 0) + 1;
  return m;
}
