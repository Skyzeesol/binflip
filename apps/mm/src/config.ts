import { PublicKey } from "@solana/web3.js";

/**
 * mm settings, validated at startup: a bad value stops the service BEFORE it can trade
 * (e.g. MM_MAX_POSITIONS=oops used to become NaN and silently disable the position limit).
 */
export interface MmConfig {
  /** The first of `leaders` (kept for logs and older callers). */
  leader: string;
  /**
   * Wallets followed (MM_LEADERS, comma separated; MM_LEADER for one). İlginç's operator runs two
   * bot wallets at a time and rotates them (7 Dec: BviQ → 9BeSx, HGhR → AhWZf).
   */
  leaders: string[];
  tickMs: number;
  txPollMs: number;
  statsMs: number;
  outDir: string;
  ws: boolean;
  commitment: "processed" | "confirmed";
  live: boolean;
  lotLamports: bigint;
  maxPositions: number;
  /** At most this many copies per leader family (LiveOptions.familyMax); 0 = off. */
  familyMax: number;
  reserveLamports: bigint;
  slippageBins: number;
  priorityMicroLamports: number;
  keepDays: number;
  staleMs: number;
  /** Live idle exit in seconds; 0 = off (default, see LiveOptions.idleSec). */
  idleExitSec: number;
  closeEmptyAccountsMin: number;
  /**
   * Automatic leader discovery (leaderDiscovery.ts): the operator's funding wallets. Empty = off.
   * A fresh wallet funded with at least `fundMinLamports` from one of them is followed too.
   */
  leaderFunders: string[];
  fundMinLamports: bigint;
  funderPollMs: number;
  /** on start, funding-wallet transfers of the last N seconds are checked too (0 = from now) */
  funderLookbackSec: number;
  /** At most this many wallets followed at once (configured + found); over it the least active idle one is dropped. */
  leadersMax: number;
  /** Live loss limit (LiveOptions.maxLossLamports); 0 = off. */
  maxLossLamports: bigint;
  /** How long the leader feed waits for a copy's close before reading on (the close goes on). */
  closeWaitMs: number;
  /** A copy that cannot be moved for this many minutes is closed (LiveOptions.stuckCloseSec); 0 = off. */
  stuckCloseMin: number;
}

export class ConfigError extends Error {}

export function parseMmConfig(env: NodeJS.ProcessEnv): MmConfig {
  const errors: string[] = [];
  const int = (name: string, def: number, min: number, max: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === "") return def;
    const v = Number(raw);
    if (!Number.isInteger(v) || v < min || v > max) {
      errors.push(`${name}=${JSON.stringify(raw)}: expected an integer in [${min}, ${max}]`);
      return def;
    }
    return v;
  };
  const sol = (name: string, def: number, min: number, max: number): bigint => {
    const raw = env[name];
    if (raw === undefined || raw === "") return BigInt(Math.round(def * 1e9));
    const v = Number(raw);
    if (!Number.isFinite(v) || v < min || v > max) {
      errors.push(`${name}=${JSON.stringify(raw)}: expected SOL in [${min}, ${max}]`);
      return BigInt(Math.round(def * 1e9));
    }
    return BigInt(Math.round(v * 1e9));
  };
  const oneOf = <T extends string>(name: string, def: T, allowed: readonly T[]): T => {
    const raw = env[name];
    if (raw === undefined || raw === "") return def;
    if (!allowed.includes(raw as T)) {
      errors.push(`${name}=${JSON.stringify(raw)}: expected one of ${allowed.join(", ")}`);
      return def;
    }
    return raw as T;
  };

  if (env.MM_LEADERS && env.MM_LEADER) errors.push("MM_LEADER and MM_LEADERS are both set: use one");
  const leaderVar = env.MM_LEADERS ? "MM_LEADERS" : "MM_LEADER";
  const leaders = [...new Set((env.MM_LEADERS ?? env.MM_LEADER ?? "BviQcBvnWv5HHxHcouTwRFhrAMPNKuMLzEaSuxCuv6eU").split(",").map((s) => s.trim()).filter(Boolean))];
  if (!leaders.length) errors.push(`${leaderVar}: no wallet given`);
  if (leaders.length > 4) errors.push(`${leaderVar}: at most 4 wallets (got ${leaders.length})`);
  for (const l of leaders) {
    try {
      new PublicKey(l);
    } catch {
      errors.push(`${leaderVar}: ${JSON.stringify(l)} is not a public key`);
    }
  }
  const leaderFunders = [...new Set((env.MM_LEADER_FUNDERS ?? "").split(",").map((x) => x.trim()).filter(Boolean))];
  if (leaderFunders.length > 4) errors.push(`MM_LEADER_FUNDERS: at most 4 wallets (got ${leaderFunders.length})`);
  for (const f of leaderFunders) {
    try {
      new PublicKey(f);
    } catch {
      errors.push(`MM_LEADER_FUNDERS: ${JSON.stringify(f)} is not a public key`);
    }
    if (leaders.includes(f)) errors.push(`MM_LEADER_FUNDERS: ${f} is also a followed leader`);
  }
  const cfg: MmConfig = {
    leader: leaders[0] ?? "",
    leaders,
    tickMs: int("MM_TICK_MS", 2000, 250, 60_000),
    txPollMs: int("MM_TX_POLL_MS", 3000, 500, 60_000),
    statsMs: int("MM_STATS_MS", 60_000, 1000, 3_600_000),
    outDir: env.MM_OUT_DIR || "mm-data",
    ws: oneOf("MM_WS", "1", ["0", "1"] as const) === "1",
    commitment: oneOf("MM_COMMITMENT", "processed", ["processed", "confirmed"] as const),
    live: oneOf("MM_LIVE", "0", ["0", "1"] as const) === "1",
    lotLamports: sol("MM_LOT_SOL", 0.1, 0.01, 5),
    maxPositions: int("MM_MAX_POSITIONS", 3, 1, 20),
    familyMax: int("MM_MAX_PER_FAMILY", 0, 0, 20),
    reserveLamports: sol("MM_RESERVE_SOL", 0.15, 0.05, 100),
    slippageBins: int("MM_SLIPPAGE_BINS", 0, 0, 10),
    priorityMicroLamports: int("MM_PRIORITY_MICROLAMPORTS", 10_000, 0, 10_000_000),
    keepDays: int("MM_KEEP_DAYS", 14, 1, 365),
    staleMs: int("MM_STALE_MS", 30_000, 5_000, 600_000),
    idleExitSec: int("MM_IDLE_EXIT_MIN", 0, 0, 1440) * 60,
    /** Close empty token accounts of unused mints every N minutes (rent back); 0 = off. */
    closeEmptyAccountsMin: int("MM_CLOSE_EMPTY_ACCOUNTS_MIN", 10, 0, 1440),
    leaderFunders,
    fundMinLamports: sol("MM_LEADER_FUND_MIN_SOL", 0.5, 0.01, 1000),
    funderPollMs: int("MM_LEADER_FUNDER_POLL_MS", 30_000, 5_000, 600_000),
    funderLookbackSec: int("MM_LEADER_FUNDER_LOOKBACK_H", 24, 0, 168) * 3600,
    leadersMax: int("MM_LEADERS_MAX", 4, 1, 6),
    maxLossLamports: env.MM_MAX_LOSS_SOL === "0" ? 0n : sol("MM_MAX_LOSS_SOL", 0, 0.01, 1000),
    closeWaitMs: int("MM_CLOSE_WAIT_MS", 15_000, 0, 300_000),
    stuckCloseMin: int("MM_STUCK_CLOSE_MIN", 20, 0, 1440),
  };
  if (cfg.leaders.length > cfg.leadersMax) errors.push(`MM_LEADERS_MAX=${cfg.leadersMax} is below the ${cfg.leaders.length} configured wallets`);
  if (cfg.familyMax > cfg.maxPositions) errors.push(`MM_MAX_PER_FAMILY=${cfg.familyMax} is above MM_MAX_POSITIONS=${cfg.maxPositions}`);
  if (cfg.familyMax && !cfg.leaderFunders.length && cfg.leaders.length < 2) errors.push("MM_MAX_PER_FAMILY needs MM_LEADER_FUNDERS or several MM_LEADERS (one family has nothing to share with)");
  if (errors.length) throw new ConfigError(`invalid mm settings (nothing started):\n  ${errors.join("\n  ")}`);
  return cfg;
}
